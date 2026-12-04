<?php
// Local DDEV helper for the item word-hint dictionary tests. Never callable through HTTP.
// usage: create | show ID... | set ID VALUE | api-checks ID ID | request-check ID | cleanup ID...
if (PHP_SAPI !== 'cli' || getenv('IS_DDEV_PROJECT') !== 'true') {
    exit("This helper is only for the local DDEV CLI.\n");
}
require dirname(__DIR__, 3) . '/bootstrap.php';
$app = Omeka\Mvc\Application::init(require OMEKA_PATH . '/application/config/application.config.php');
$services = $app->getServiceManager();
$api = $services->get('Omeka\ApiManager');
$connection = $services->get('Omeka\Connection');
$auth = $services->get('Omeka\AuthenticationService');
$auth->setStorage(new Laminas\Authentication\Storage\NonPersistent());
const EDITOR_EMAIL = 'kobun-dictionary-test-editor@example.com';
const FIELD = KobunOcrTranslation\WordHintDictionary::FIELD;

function login($services, string $role): void
{
    $criteria = $role === 'editor' ? ['email' => EDITOR_EMAIL] : ['role' => $role, 'isActive' => true];
    $user = $services->get('Omeka\EntityManager')->getRepository(Omeka\Entity\User::class)->findOneBy($criteria);
    if (!$user) {
        throw new RuntimeException("No local $role user for the test.");
    }
    $services->get('Omeka\AuthenticationService')->getStorage()->write($user);
}
function dictionary($connection, int $id): string
{
    return KobunOcrTranslation\WordHintDictionary::forItem($connection, $id);
}
$checks = 0;
function check(bool $condition, string $message): void
{
    global $checks;
    if (!$condition) {
        throw new RuntimeException($message);
    }
    $checks++;
}

$action = $argv[1] ?? '';
$ids = array_map('intval', array_slice($argv, 2));
login($services, 'global_admin');
if ($action === 'create') {
    if (!$api->search('users', ['email' => EDITOR_EMAIL])->getTotalResults()) {
        $api->create('users', ['o:email' => EDITOR_EMAIL, 'o:name' => 'Kobun dictionary test editor',
            'o:role' => 'editor', 'o:is_active' => true]);
    }
    $title = $api->search('properties', ['term' => 'dcterms:title'])->getContent()[0]->id();
    $items = [];
    foreach ([1, 2] as $number) {
        $items[] = $api->create('items', ['o:is_public' => false, 'dcterms:title' => [[
            'type' => 'literal', 'property_id' => $title, '@value' => "Kobun OCR dictionary test $number"]]])->getContent()->id();
    }
    echo json_encode(['items' => $items]), "\n";
} elseif ($action === 'show') {
    echo json_encode(array_combine($ids, array_map(fn ($id) => dictionary($connection, $id), $ids))), "\n";
} elseif ($action === 'set') {
    KobunOcrTranslation\WordHintDictionary::save($connection, $ids[0], $argv[3] ?? '');
    echo json_encode([$ids[0] => dictionary($connection, $ids[0])]), "\n";
} elseif ($action === 'api-checks') {
    [$first, $second] = $ids;
    $partial = ['isPartial' => true];
    $api->update('items', $first, [FIELD => 'unidic-kinsei-bungo'], [], $partial);
    check(dictionary($connection, $first) === 'unidic-kinsei-bungo', 'Administrator could not set the dictionary');
    try {
        $api->update('items', $first, [FIELD => 'unidic-unknown'], [], $partial);
        check(false, 'An unknown dictionary was accepted');
    } catch (Omeka\Api\Exception\ValidationException $e) {
        check(isset($e->getErrorStore()->getErrors()[FIELD]), 'The validation error does not name the field');
    }
    check(dictionary($connection, $first) === 'unidic-kinsei-bungo', 'A rejected update changed the dictionary');
    $api->update('items', $first, ['o:is_public' => false], [], $partial);
    check(dictionary($connection, $first) === 'unidic-kinsei-bungo', 'An update without the field changed the dictionary');
    login($services, 'editor');
    $api->update('items', $first, [FIELD => 'none'], [], $partial);
    check(dictionary($connection, $first) === 'unidic-kinsei-bungo', 'An editor changed the dictionary');
    login($services, 'global_admin');
    $api->batchUpdate('items', [$first, $second], [FIELD => 'unidic-kinsei-edo'], ['collectionAction' => 'replace']);
    check(dictionary($connection, $first) === 'unidic-kinsei-edo' && dictionary($connection, $second) === 'unidic-kinsei-edo', 'Batch update failed');
    $api->batchUpdate('items', [$first, $second], [FIELD => 'default'], ['collectionAction' => 'replace']);
    check(dictionary($connection, $first) === '' && dictionary($connection, $second) === '', 'Batch reset failed');
    $created = $api->create('items', ['o:is_public' => false, FIELD => 'none'])->getContent()->id();
    check(dictionary($connection, $created) === 'none', 'Item creation did not record the dictionary');
    $api->delete('items', $created);
    check((int) $connection->fetchOne('SELECT COUNT(*) FROM ' . KobunOcrTranslation\WordHintDictionary::TABLE . ' WHERE item_id = ?', [$created]) === 0,
        'Deleting the item left its dictionary');
    echo "item dictionary API checks passed: $checks\n";
} elseif ($action === 'request-check') {
    // What each Omeka adapter adds to a translation request for the item, asked of the real local worker.
    // The expected values assume a local runtime with unidic-kinsei-edo installed and unidic-kinsei-bungo not.
    $doc = ['id' => str_repeat('0', 24), 'source' => ['item_id' => $ids[0]]];
    $call = static function (string $class, array $args) use ($app) {
        $controller = new $class();
        $controller->setEvent((new Laminas\Mvc\MvcEvent())->setApplication($app));
        $method = new ReflectionMethod($controller, 'wordHintFields');
        $method->setAccessible(true);
        return $method->invokeArgs($controller, $args);
    };
    $expected = ['unidic-kinsei-edo' => ['word_hint_dictionary' => 'unidic-kinsei-edo'], 'unidic-kinsei-bungo' => [],
        'none' => ['word_hint_dictionary' => 'none'], 'default' => []];
    foreach ($expected as $value => $fields) {
        KobunOcrTranslation\WordHintDictionary::save($connection, $ids[0], $value);
        check($call(KobunOcrTranslation\Controller\WorkspaceController::class, [$doc, ['operation' => 'translate']]) === $fields, "Workspace request for $value");
        check($call(KobunOcrTranslation\Controller\ReadingController::class, [$doc]) === $fields, "Reading request for $value");
    }
    KobunOcrTranslation\WordHintDictionary::save($connection, $ids[0], 'unidic-kinsei-edo');
    // The workspace leaves an explicit choice and other operations alone.
    check($call(KobunOcrTranslation\Controller\WorkspaceController::class, [$doc, ['operation' => 'translate', 'word_hint_dictionary' => 'none']]) === [], 'Explicit choice');
    check($call(KobunOcrTranslation\Controller\WorkspaceController::class, [$doc, ['operation' => 'recognize']]) === [], 'Recognition');
    KobunOcrTranslation\WordHintDictionary::save($connection, $ids[0], 'default');
    echo "request checks against the local worker passed: $checks\n";
} elseif ($action === 'cleanup') {
    foreach ($ids as $id) {
        $api->delete('items', $id);
    }
    foreach ($api->search('users', ['email' => EDITOR_EMAIL])->getContent() as $user) {
        $api->delete('users', $user->id());
    }
    echo "Temporary items and editor removed.\n";
} else {
    exit("Usage: create | show ID... | set ID VALUE | api-checks ID ID | request-check ID | cleanup ID...\n");
}
