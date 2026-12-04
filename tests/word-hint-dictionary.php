<?php
declare(strict_types=1);
require dirname(__DIR__, 3) . '/vendor/autoload.php';
require __DIR__ . '/../src/WordHintDictionary.php';
use KobunOcrTranslation\WordHintDictionary as Dictionary;

$checks = 0;
function check(bool $condition, string $message = 'Word-hint dictionary check failed'): void {
    global $checks;
    if (!$condition) { throw new RuntimeException($message); }
    $checks++;
}
function rejects($value): bool {
    try { Dictionary::validate($value); } catch (InvalidArgumentException $e) { return true; }
    return false;
}

// The catalog comes from the worker's models.json, so PHP and the worker accept the same ids.
$catalog = json_decode((string) file_get_contents(__DIR__ . '/../worker/models.json'), true);
check(array_keys(Dictionary::catalog()) === array_column($catalog['dictionaries'], 'id'));
check(Dictionary::validate(null) === '' && Dictionary::validate('') === '' && Dictionary::validate('default') === '');
check(Dictionary::validate('none') === 'none' && Dictionary::validate('unidic-kinsei-bungo') === 'unidic-kinsei-bungo');
foreach (['unidic-unknown', 'UNIDIC-CHUKO', 3, ['unidic-chuko'], true] as $value) {
    check(rejects($value), 'Accepted ' . json_encode($value));
}
check(array_keys(Dictionary::options()) === array_merge(['default', 'none'], array_keys(Dictionary::catalog())));
check(Dictionary::label('unidic-kinsei-edo') === '近世江戸口語UniDic 2025.12（江戸の洒落本・人情本などの話し言葉）');
check(str_starts_with(Dictionary::label(''), '既定') && Dictionary::label('none') === '使わない');

$user = static fn (string $role) => new class($role) {
    public function __construct(private string $role) {}
    public function getRole() { return $this->role; }
};
check(Dictionary::canManage($user('global_admin')) && Dictionary::canManage($user('site_admin')));
foreach (['editor', 'reviewer', 'author', 'researcher'] as $role) {
    check(!Dictionary::canManage($user($role)));
}
check(!Dictionary::canManage(null));

// Storage: one row per item, removed again for the default. (The bundled DBAL 2 SQLite
// driver raises deprecations on newer PHP; they concern the vendor code, not this module.)
$reporting = error_reporting(E_ALL & ~E_DEPRECATED);
$connection = Doctrine\DBAL\DriverManager::getConnection(['driver' => 'pdo_sqlite', 'memory' => true]);
$connection->executeStatement('CREATE TABLE ' . Dictionary::TABLE . ' (item_id INTEGER PRIMARY KEY, dictionary VARCHAR(64) NOT NULL, modified DATETIME NOT NULL)');
check(Dictionary::forItem($connection, 7) === '');
Dictionary::save($connection, 7, 'unidic-kinsei-bungo');
Dictionary::save($connection, 8, 'none');
check(Dictionary::forItem($connection, 7) === 'unidic-kinsei-bungo' && Dictionary::forItem($connection, 8) === 'none');
Dictionary::save($connection, 7, 'unidic-kinsei-edo');
check(Dictionary::forItem($connection, 7) === 'unidic-kinsei-edo');
check((int) $connection->fetchOne('SELECT COUNT(*) FROM ' . Dictionary::TABLE) === 2);
Dictionary::save($connection, 7, 'default');
check(Dictionary::forItem($connection, 7) === '' && (int) $connection->fetchOne('SELECT COUNT(*) FROM ' . Dictionary::TABLE) === 1);
try {
    Dictionary::save($connection, 8, 'unidic-unknown');
    check(false, 'Saved an unknown dictionary');
} catch (InvalidArgumentException $e) {
    check(Dictionary::forItem($connection, 8) === 'none');
}

error_reporting($reporting);

// Requests: only a dictionary the worker reports as installed is sent; otherwise the worker default applies.
$listing = static fn (): array => ['default' => 'unidic-chuko', 'dictionaries' => [
    ['id' => 'unidic-chuko', 'installed' => true], ['id' => 'unidic-kinsei-bungo', 'installed' => true],
    ['id' => 'unidic-kinsei-edo', 'installed' => false]]];
$unavailable = static function (): array { throw new RuntimeException('Not found'); };
$calls = 0;
$counted = static function () use (&$calls, $listing): array { $calls++; return $listing(); };
check(Dictionary::requestFields('', $counted) === [] && $calls === 0, 'The default needs no listing');
check(Dictionary::requestFields('unidic-kinsei-bungo', $listing) === ['word_hint_dictionary' => 'unidic-kinsei-bungo']);
check(Dictionary::requestFields('none', $listing) === ['word_hint_dictionary' => 'none']);
check(Dictionary::requestFields('unidic-kinsei-edo', $listing) === [], 'A missing dictionary must not block translation');
check(Dictionary::requestFields('unidic-chusei-kougo', $listing) === []);
check(Dictionary::requestFields('unidic-kinsei-bungo', $unavailable) === [] && Dictionary::requestFields('none', $unavailable) === [],
    'An older worker without GET /dictionaries keeps its default');

echo "word-hint dictionary checks passed: $checks\n";
