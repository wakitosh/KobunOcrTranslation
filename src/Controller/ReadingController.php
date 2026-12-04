<?php
declare(strict_types=1);

namespace KobunOcrTranslation\Controller;

use Laminas\Http\Client;
use Laminas\Mvc\Controller\AbstractActionController;
use Laminas\Session\Container;
use Laminas\Validator\Csrf;
use KobunOcrTranslation\ClientAddress;
use KobunOcrTranslation\VisitorLlmPolicy;
use KobunOcrTranslation\ReadingScope;
use KobunOcrTranslation\ReadingCachePolicy;
use KobunOcrTranslation\ExecutionPolicy;
use KobunOcrTranslation\WordHintDictionary;

class ExecutionBusyException extends \RuntimeException
{
    public string $reason;
    public function __construct(string $message, string $reason)
    {
        parent::__construct($message, 429);
        $this->reason = $reason;
    }
}

class PublicRateLimitException extends \RuntimeException
{
    public int $retryAfter;
    public int $retryAt;
    public int $limit;

    public function __construct(int $retryAfter, int $retryAt, int $limit, string $subject, string $client = 'この端末')
    {
        $this->retryAfter = $retryAfter;
        $this->retryAt = $retryAt;
        $this->limit = $limit;
        $minutes = max(1, (int) ceil($retryAfter / 60));
        parent::__construct("{$client}では{$subject}を1時間に{$limit}回まで利用できます。次に試せるまで約{$minutes}分です。", 429);
    }
}

/** Public, site-scoped access to sanitized reading assistance results. */
class ReadingController extends AbstractActionController
{
    private bool $policySynchronized = false;

    private function cachePolicy(): array
    {
        return ReadingCachePolicy::load($this->services()->get('Omeka\Settings'));
    }

    private function readingScope(): string
    {
        $header = $this->getRequest()->getHeaders()->get('X-Kobun-Reading');
        return ReadingScope::derive($header ? $header->getFieldValue() : '',
            (string) @file_get_contents($this->options()['token_file']));
    }

    private function requestScope(): string
    {
        $this->readingScope(); // Validate the page nonce as well as the browser session.
        return ReadingScope::session((string) @file_get_contents($this->options()['token_file']));
    }

    private function errorData(\Throwable $error, string $fallback): array
    {
        return ['error' => $error->getMessage() ?: $fallback]
            + ($error instanceof ExecutionBusyException ? ['error_reason' => $error->reason] : []);
    }
    private function jsonResponse(array $data, int $status = 200)
    {
        $response = $this->getResponse();
        $response->setStatusCode($status);
        $response->getHeaders()->addHeaderLine('Content-Type', 'application/json; charset=utf-8');
        $response->getHeaders()->addHeaderLine('Cache-Control', 'no-store, private');
        $response->getHeaders()->addHeaderLine('X-Content-Type-Options', 'nosniff');
        $response->setContent(json_encode($data, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR));
        return $response;
    }

    private function services()
    {
        return $this->getEvent()->getApplication()->getServiceManager();
    }

    private function options(): array
    {
        return $this->services()->get('Config')['kobun_ocr'];
    }

    private function cacheAdministrator()
    {
        $identity = $this->services()->get('Omeka\\AuthenticationService')->getIdentity();
        return $identity && $identity->getRole() === 'global_admin' ? $identity : null;
    }

    private function enabled(bool $translation = false): bool
    {
        $settings = $this->services()->get('Omeka\Settings\Site');
        if ($translation && !(bool) $settings->get('kobun_ocr_public_translation_enabled', false)) {
            return false;
        }
        $services = $this->services();
        $theme = $services->get('Omeka\Site\ThemeManager')->getCurrentTheme();
        $blocks = $services->get('Omeka\ResourcePageBlockLayoutManager')->getResourcePageBlocks($theme);
        foreach ($blocks['items'] ?? [] as $regionBlocks) {
            if (in_array('kobunReadingAssistance', $regionBlocks, true)) {
                return true;
            }
        }
        return false;
    }

    private function requirePost(int $maxBytes = 8192): array
    {
        if (!$this->getRequest()->isPost()) {
            throw new \InvalidArgumentException('POSTで送信してください。');
        }
        $header = $this->getRequest()->getHeaders()->get('X-Kobun-CSRF');
        if (!$header || !(new Csrf(['name' => 'kobun_ocr_public', 'timeout' => 3600]))->isValid($header->getFieldValue())) {
            throw new \RuntimeException('画面の有効期限が切れました。ページを再読み込みしてください。', 403);
        }
        if (strlen($this->getRequest()->getContent()) > $maxBytes) {
            throw new \InvalidArgumentException('入力が大きすぎます。');
        }
        $body = json_decode($this->getRequest()->getContent(), true, 16, JSON_THROW_ON_ERROR);
        if (!is_array($body)) {
            throw new \InvalidArgumentException('入力形式が不正です。');
        }
        return $body;
    }

    private function site()
    {
        return $this->currentSite();
    }

    private function itemBelongsToSite($item): bool
    {
        if (!$item->isPublic()) {
            return false;
        }
        $siteId = (int) $this->site()->id();
        foreach ($item->sites() as $site) {
            if ((int) $site->id() === $siteId) {
                return true;
            }
        }
        return false;
    }

    private function imageSource($media, string $workflow): array
    {
        $item = $media->item();
        if (!$media->isPublic() || !$this->itemBelongsToSite($item)) {
            throw new \RuntimeException('この画像は公開されていません。', 404);
        }
        $data = $media->mediaData();
        if ($media->ingester() !== 'iiif' || !is_array($data)) {
            throw new \InvalidArgumentException('この画像は現在のOCR対象形式ではありません。');
        }
        $service = rtrim((string) ($data['id'] ?? $data['@id'] ?? ''), '/');
        $uri = parse_url($service);
        if (!$uri || ($uri['scheme'] ?? '') !== 'https'
            || !in_array(strtolower((string) ($uri['host'] ?? '')), $this->options()['image_hosts'], true)
            || isset($uri['user']) || isset($uri['pass']) || isset($uri['query']) || isset($uri['fragment'])
            || (isset($uri['port']) && $uri['port'] !== 443)) {
            throw new \InvalidArgumentException('この画像サービスはOCR対象として許可されていません。');
        }
        return [
            'workflow' => $workflow,
            'item_id' => (int) $item->id(),
            'media_id' => (int) $media->id(),
            'item_identifier' => (string) $item->value('dcterms:identifier'),
            'title' => (string) $media->displayTitle(),
            'item_title' => (string) $item->displayTitle(),
            'service_id' => $service,
            'image_url' => $service . '/full/!2400,2400/0/default.jpg',
            'native_width' => (int) ($data['width'] ?? 0),
            'native_height' => (int) ($data['height'] ?? 0),
            'canvas_id' => null,
        ];
    }

    private function upstream(string $method, string $endpoint, ?array $body = null)
    {
        $options = $this->options();
        if (!$this->policySynchronized) {
            ReadingCachePolicy::synchronize($options, $this->cachePolicy());
            ExecutionPolicy::synchronize($options, ExecutionPolicy::load($this->services()->get('Omeka\Settings')));
            $this->policySynchronized = true;
        }
        $token = @file_get_contents($options['token_file']);
        if (!$token) {
            throw new \RuntimeException('閲覧支援は現在利用できません。', 503);
        }
        $client = new Client(rtrim($options['backend_url'], '/') . '/' . $endpoint, [
            'timeout' => 45,
            'maxredirects' => 0,
        ]);
        $client->setMethod($method);
        $client->setHeaders(['Authorization' => 'Bearer ' . trim($token)]);
        if ($body !== null) {
            $client->setEncType('application/json');
            $client->setRawBody(json_encode($body, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR));
        }
        return $client->send();
    }

    private function decode($response): array
    {
        $data = json_decode($response->getBody(), true, 64, JSON_THROW_ON_ERROR);
        if (!$response->isSuccess()) {
            if ($response->getStatusCode() === 429 && in_array($data['error_reason'] ?? '', ['queue_full', 'session_busy'], true)) {
                throw new ExecutionBusyException((string) $data['error'], $data['error_reason']);
            }
            throw new \RuntimeException((string) ($data['error'] ?? 'OCR処理を開始できません。'), $response->getStatusCode());
        }
        return $data;
    }

    private function readPublicDocument(string $id): array
    {
        if (!preg_match('/^[a-f0-9]{24}$/', $id)) {
            throw new \RuntimeException('結果が見つかりません。', 404);
        }
        $doc = $this->decode($this->upstream('GET', 'documents/' . $id));
        $source = $doc['source'] ?? [];
        if (($source['cache_scope'] ?? 'shared') !== 'shared' && ($source['cache_scope'] ?? '') !== $this->readingScope()) {
            throw new \RuntimeException('結果が見つかりません。', 404);
        }
        $media = $this->api()->read('media', (int) ($source['media_id'] ?? 0))->getContent();
        $expected = $this->imageSource($media, (string) ($doc['workflow'] ?? 'editorial'));
        if ((int) ($source['item_id'] ?? 0) !== $expected['item_id']
            || ($source['service_id'] ?? '') !== $expected['service_id']
            || (($doc['workflow'] ?? 'editorial') === 'editorial' && ($doc['publication_state'] ?? 'draft') !== 'published')) {
            throw new \RuntimeException('結果が見つかりません。', 404);
        }
        return $doc;
    }

    private function rateLimit(string $bucket): void
    {
        $options = $this->options();
        $limit = $bucket === 'translation'
            ? max(1, (int) ($options['public_translations_per_hour'] ?? 6))
            : max(1, (int) ($options['public_ocr_pages_per_hour'] ?? $options['public_jobs_per_hour'] ?? 24));
        // v2 counts one requested page, rather than layout and recognition as
        // two separate jobs. The site id keeps independent site allowances.
        $session = new Container('kobun_ocr_public_limits_v2');
        $key = (int) $this->site()->id() . ':' . $bucket;
        $now = time();
        $buckets = (array) ($session->buckets ?? []);
        $times = array_values(array_filter((array) ($buckets[$key] ?? []), static fn ($time) => is_int($time) && $time > $now - 3600));
        if (count($times) >= $limit) {
            $retryAt = min($times) + 3600;
            throw new PublicRateLimitException(max(1, $retryAt - $now), $retryAt, $limit, $this->rateSubject($bucket));
        }
        $this->clientAllowance($bucket, 'take');
        $times[] = $now;
        $buckets[$key] = $times;
        $session->buckets = $buckets;
    }

    private function rateSubject(string $bucket): string
    {
        return $bucket === 'translation' ? '現代語訳' : '翻刻の作成・再認識';
    }

    /** A new browser session costs nothing, so the session limit alone stops no one. */
    private function clientAllowance(string $bucket, string $action): void
    {
        $options = $this->options();
        $limit = (int) ($options[$bucket === 'translation'
            ? 'public_translations_per_client_hour' : 'public_ocr_pages_per_client_hour'] ?? 0);
        if ($limit <= 0) {
            return;
        }
        $address = ClientAddress::resolve($this->getRequest()->getServer()->toArray(), (array) ($options['trusted_proxies'] ?? []));
        $result = $this->decode($this->upstream('POST', 'client-allowance', [
            'key' => ClientAddress::key($address, trim((string) @file_get_contents($options['token_file']))),
            'bucket' => $bucket, 'limit' => $limit, 'action' => $action,
        ]));
        if (empty($result['allowed'])) {
            throw new PublicRateLimitException(max(1, (int) ($result['retry_after'] ?? 1)), (int) ($result['retry_at'] ?? 0),
                (int) ($result['limit'] ?? $limit), $this->rateSubject($bucket), 'この接続元');
        }
    }

    private function releaseRateLimit(string $bucket, bool $client = true): void
    {
        if ($client) {
            $this->clientAllowance($bucket, 'release');
        }
        $session = new Container('kobun_ocr_public_limits_v2');
        $key = (int) $this->site()->id() . ':' . $bucket;
        $buckets = (array) ($session->buckets ?? []);
        $times = (array) ($buckets[$key] ?? []);
        array_pop($times);
        $buckets[$key] = $times;
        $session->buckets = $buckets;
    }

    /** The item's word-hint dictionary, so a shared translation depends on the item, not on who asked. */
    private function wordHintFields(array $doc): array
    {
        return WordHintDictionary::requestFields(
            WordHintDictionary::forItem($this->services()->get('Omeka\Connection'), (int) ($doc['source']['item_id'] ?? 0)),
            fn (): array => $this->decode($this->upstream('GET', 'dictionaries')));
    }

    private function submit(array $doc, string $operation, ?string $rateBucket = null): array
    {
        if (in_array($doc['job']['status'] ?? '', ['queued', 'running'], true)) {
            return $doc;
        }
        if ($rateBucket !== null) {
            $this->rateLimit($rateBucket);
        }
        try {
            return $this->decode($this->upstream('POST', 'documents/' . $doc['id'] . '/jobs', [
                'operation' => $operation,
                'base_revision' => (int) $doc['revision'],
                'request_scope' => $this->requestScope(),
            ] + ($operation === 'translate' ? $this->wordHintFields($doc) : [])));
        } catch (\Throwable $e) {
            // A rejected queue request did not consume inference capacity.
            if ($rateBucket !== null) {
                $this->releaseRateLimit($rateBucket);
            }
            throw $e;
        }
    }

    private function publicData(array $doc, ?array $personal = null): array
    {
        $published = ($doc['workflow'] ?? 'editorial') === 'editorial'
            && ($doc['publication_state'] ?? 'draft') === 'published';
        $lines = [];
        $verticalLines = 0;
        foreach ((array) ($doc['lines'] ?? []) as $line) {
            if (array_key_exists('raw', $line)) {
                $direction = in_array($line['direction'] ?? '', ['vertical', 'horizontal'], true)
                    ? $line['direction']
                    : ((float) ($line['width'] ?? 0) < (float) ($line['height'] ?? 0) ? 'vertical' : 'horizontal');
                if ($direction === 'vertical') {
                    $verticalLines++;
                }
                $lines[] = [
                    'order' => (int) ($line['readingOrder'] ?? count($lines) + 1),
                    'text' => (string) $line['raw'],
                    'direction' => $direction,
                ];
            }
        }
        usort($lines, static fn (array $a, array $b): int => $a['order'] <=> $b['order']);
        $writingDirection = count($lines) < $verticalLines * 2 ? 'vertical' : 'horizontal';
        $savedReadingDirection = (string) ($doc['reading_direction'] ?? 'auto');
        $readingDirection = in_array($savedReadingDirection, ['ltr', 'rtl'], true)
            ? $savedReadingDirection
            : ($writingDirection === 'vertical' ? 'rtl' : 'ltr');
        $translationEnabled = $this->enabled(true);
        $translation = $translationEnabled ? ($personal['translation'] ?? $doc['translation'] ?? null) : null;
        $jobDoc = $personal ?? $doc;
        $policy = $this->cachePolicy();
        $shared = ($doc['workflow'] ?? '') === 'assist' && ($doc['source']['cache_scope'] ?? 'shared') === 'shared';
        $origin = $doc['ocr_generated_at'] ?? $doc['cache_completed_at'] ?? $doc['created_at'] ?? time();
        $ocrExpiry = $published ? null : $origin + ($shared && isset($doc['ocr_generated_at'])
            ? $policy['ocr_ttl_hours'] * 3600 : $policy['private_ttl_minutes'] * 60);
        $translationExpiry = null;
        if ($translation !== null && ($personal !== null || !$published)) {
            $translationExpiry = ($personal['translation_generated_at'] ?? $doc['translation_generated_at'] ?? time())
                + ($personal !== null ? $policy['private_ttl_minutes'] : $policy['translation_ttl_minutes']) * 60;
            if ($ocrExpiry !== null) $translationExpiry = min($ocrExpiry, $translationExpiry);
        }
        $translationScope = $personal !== null ? 'private' : ($published ? 'published'
            : ($policy['translation_mode'] === 'shared' && $shared ? 'shared' : 'private'));
        return [
            'id' => (string) $doc['id'],
            'quality' => $published ? 'published' : 'machine',
            'label' => $published ? '図書館確認済み' : '機械生成・未確認',
            'status' => (string) ($doc['status'] ?? 'image'),
            'revision' => (int) ($doc['revision'] ?? 0),
            // A published snapshot stays stable while an administrator starts
            // a new draft operation against the same editorial document.
            'job' => (!$published || $personal !== null) && isset($jobDoc['job']) ? [
                'operation' => (string) ($jobDoc['job']['operation'] ?? ''),
                'status' => (string) ($jobDoc['job']['status'] ?? ''),
                'error' => (string) ($jobDoc['job']['error'] ?? ''),
                'phase' => (string) ($jobDoc['job']['phase'] ?? ''),
                'jobs_ahead' => (int) ($jobDoc['job']['jobs_ahead'] ?? 0),
                // Remaining-time estimate of a running local translation, when the worker has one.
                'progress' => is_array($jobDoc['job']['progress'] ?? null)
                    && is_numeric($jobDoc['job']['progress']['eta_seconds'] ?? null) ? [
                    'phase' => (string) ($jobDoc['job']['progress']['phase'] ?? ''),
                    'eta_seconds' => max(0, (int) $jobDoc['job']['progress']['eta_seconds']),
                ] : null,
            ] : null,
            'lines' => $lines,
            'writing_direction' => $writingDirection,
            'reading_direction' => $readingDirection,
            'transcription' => implode("\n", array_column($lines, 'text')),
            'transcription_credit' => $published ? (string) ($doc['transcription_credit'] ?? '') : '',
            'transcription_metadata' => $published ? (array) ($doc['transcription_metadata'] ?? []) : [],
            'translation' => is_array($translation) ? [
                'text' => (string) ($translation['text'] ?? ''),
                'model' => (string) ($translation['model'] ?? ''),
                'provider' => (string) ($translation['provider'] ?? ''),
                'human_edited' => (bool) ($translation['human_edited'] ?? false),
                'method' => (string) ($translation['method'] ?? (!empty($translation['model']) ? 'machine' : 'manual')),
                'uncertainties' => array_values((array) ($translation['uncertainties'] ?? [])),
                'warnings' => array_values((array) ($translation['review_warnings'] ?? [])),
            ] : null,
            'translation_available' => $translationEnabled,
            'can_manage_cache' => $shared && $this->cacheAdministrator() !== null,
            'can_adjust_layout' => !$published && ($doc['workflow'] ?? '') === 'assist',
            'layout_line_count' => count((array) ($doc['lines'] ?? [])),
            'transcription_scope' => $published ? 'published' : ($shared ? 'shared' : 'private'),
            'visitor_layout' => (bool) ($doc['visitor_layout'] ?? false),
            'can_manage_translation_cache' => $shared && $policy['translation_mode'] === 'shared' && $this->cacheAdministrator() !== null,
            'translation_scope' => $translationScope,
            'translation_request_id' => $personal !== null ? (string) $personal['id'] : null,
            'ocr_expires_at' => $ocrExpiry,
            'translation_expires_at' => $translationExpiry,
            'provenance' => [
                'image_sha256' => (string) ($doc['image_sha256'] ?? ''),
                'operations' => (array) ($doc['provenance'] ?? []),
                'reviewed_at' => $published ? ($doc['reviewed_at'] ?? null) : null,
            ],
        ];
    }

    public function startAction()
    {
        try {
            if (!$this->enabled()) {
                throw new \RuntimeException('このサイトでは閲覧支援を公開していません。', 404);
            }
            $body = $this->requirePost();
            $media = $this->api()->read('media', (int) ($body['media_id'] ?? 0))->getContent();
            $editorialSource = $this->imageSource($media, 'editorial');
            $publishedResponse = $this->upstream('POST', 'documents/find', $editorialSource);
            if ($publishedResponse->isSuccess()) {
                $published = json_decode($publishedResponse->getBody(), true, 64, JSON_THROW_ON_ERROR);
                if (($published['publication_state'] ?? 'draft') === 'published') {
                    return $this->jsonResponse($this->publicData($published));
                }
            }
            $source = $this->imageSource($media, 'assist');
            $source['cache_scope'] = $this->cachePolicy()['ocr_mode'] === 'shared' ? 'shared' : $this->readingScope();
            // The worker downloads and stores a new image as soon as it is asked
            // to, so a new page is charged first. One it already holds is not.
            $charged = false;
            if ($this->upstream('POST', 'documents/find', $source)->getStatusCode() === 404) {
                $this->rateLimit('ocr');
                $charged = true;
            }
            $stored = false;
            try {
                $doc = $this->decode($this->upstream('POST', 'documents', $source));
                $stored = true;
                if (!$doc['lines'] && !in_array($doc['job']['status'] ?? '', ['queued', 'running'], true)) {
                    $doc = $this->submit($doc, 'layout', $charged ? null : 'ocr');
                } elseif (($doc['job']['status'] ?? '') === 'error'
                    && array_filter($doc['lines'], static fn ($line) => !array_key_exists('raw', $line))) {
                    $doc = $this->submit($doc, 'recognize');
                }
            } catch (\Throwable $e) {
                // A full queue did not spend inference capacity, but an image
                // already stored did cost something, so the client stays charged.
                if ($charged) {
                    $this->releaseRateLimit('ocr', !$stored);
                }
                throw $e;
            }
            return $this->jsonResponse($this->publicData($doc), 202);
        } catch (PublicRateLimitException $e) {
            return $this->jsonResponse([
                'error' => $e->getMessage(),
                'retry_after' => $e->retryAfter,
                'retry_at' => $e->retryAt,
                'limit' => $e->limit,
            ], 429);
        } catch (\JsonException | \InvalidArgumentException $e) {
            return $this->jsonResponse(['error' => $e->getMessage()], 400);
        } catch (\Throwable $e) {
            $status = in_array((int) $e->getCode(), [403, 404, 409, 410, 429, 503], true) ? (int) $e->getCode() : 503;
            return $this->jsonResponse($this->errorData($e, '閲覧支援を開始できません。'), $status);
        }
    }

    public function statusAction()
    {
        try {
            if (!$this->enabled()) {
                throw new \RuntimeException('結果が見つかりません。', 404);
            }
            $doc = $this->readPublicDocument((string) $this->params()->fromQuery('id', ''));
            $personalId = (string) $this->params()->fromQuery('translation_id', '');
            $personal = $personalId !== '' ? $this->readPublicDocument($personalId) : null;
            if ($personal !== null && (($personal['workflow'] ?? '') !== 'assist_translation'
                || ($personal['parent_id'] ?? '') !== $doc['id'])) {
                throw new \RuntimeException('結果が見つかりません。', 404);
            }
            return $this->jsonResponse($this->publicData($doc, $personal));
        } catch (\Throwable $e) {
            $status = in_array((int) $e->getCode(), [403, 404, 410], true) ? (int) $e->getCode() : 503;
            return $this->jsonResponse(['error' => $e->getMessage() ?: '結果を取得できません。'], $status);
        }
    }

    private function layoutDocument(string $id): array
    {
        if (!$this->enabled()) {
            throw new \RuntimeException('このサイトでは閲覧支援を公開していません。', 404);
        }
        $this->readingScope();
        $doc = $this->readPublicDocument($id);
        if (($doc['workflow'] ?? '') !== 'assist') {
            throw new \RuntimeException('確認済みデータの修正は、権限のあるアカウントで管理画面から行ってください。', 409);
        }
        return $doc;
    }

    public function layoutAction()
    {
        try {
            $body = $this->requirePost();
            if (count($body) !== 2 || !is_string($body['id'] ?? null) || !is_int($body['base_revision'] ?? null)) {
                throw new \InvalidArgumentException('レイアウトの指定が不正です。');
            }
            $doc = $this->layoutDocument($body['id']);
            if ((int) $doc['revision'] !== $body['base_revision'] || in_array($doc['job']['status'] ?? '', ['queued', 'running'], true)) {
                throw new \RuntimeException('結果が更新されたか処理中です。結果を開き直してから調整してください。', 409);
            }
            $lines = array_map(static function (array $line): array {
                return array_intersect_key($line, array_flip(['id', 'x', 'y', 'width', 'height', 'readingOrder', 'confidence', 'classId', 'direction', 'raw']));
            }, (array) $doc['lines']);
            return $this->jsonResponse(['id' => $doc['id'], 'revision' => (int) $doc['revision'],
                'width' => (int) $doc['width'], 'height' => (int) $doc['height'],
                'lines' => $lines, 'reading_direction' => $doc['reading_direction'] ?? 'auto']);
        } catch (\JsonException | \InvalidArgumentException $e) {
            return $this->jsonResponse(['error' => $e->getMessage()], 400);
        } catch (\Throwable $e) {
            $status = in_array((int) $e->getCode(), [403, 404, 409, 410, 503], true) ? (int) $e->getCode() : 503;
            return $this->jsonResponse(['error' => $e->getMessage()], $status);
        }
    }

    public function layoutImageAction()
    {
        try {
            $doc = $this->layoutDocument((string) $this->params()->fromQuery('id', ''));
            $upstream = $this->upstream('GET', 'documents/' . $doc['id'] . '/image');
            if (!$upstream->isSuccess()) {
                throw new \RuntimeException('画像を取得できません。', 503);
            }
            $response = $this->getResponse();
            $response->getHeaders()->addHeaderLine('Content-Type', 'image/jpeg');
            $response->getHeaders()->addHeaderLine('Cache-Control', 'no-store, private');
            $response->getHeaders()->addHeaderLine('X-Content-Type-Options', 'nosniff');
            $response->setContent($upstream->getBody());
            return $response;
        } catch (\Throwable $e) {
            $status = in_array((int) $e->getCode(), [403, 404, 409, 410], true) ? (int) $e->getCode() : 503;
            return $this->jsonResponse(['error' => $e->getMessage()], $status);
        }
    }

    public function layoutRecognizeAction()
    {
        $charged = false;
        try {
            $body = $this->requirePost(262144);
            if (count($body) !== 4 || !is_string($body['id'] ?? null) || !is_int($body['base_revision'] ?? null)
                || !is_array($body['lines'] ?? null) || count($body['lines']) < 1 || count($body['lines']) > 500
                || !in_array($body['reading_direction'] ?? null, ['auto', 'ltr', 'rtl'], true)) {
                throw new \InvalidArgumentException('レイアウトの指定が不正です。');
            }
            $doc = $this->layoutDocument($body['id']);
            $this->rateLimit('ocr');
            $charged = true;
            $updated = $this->decode($this->upstream('POST', 'documents/' . $doc['id'] . '/visitor-layout', [
                'scope' => $this->readingScope(), 'request_scope' => $this->requestScope(),
                'base_revision' => $body['base_revision'], 'lines' => $body['lines'],
                'reading_direction' => $body['reading_direction'],
            ]));
            return $this->jsonResponse($this->publicData($updated), 202);
        } catch (PublicRateLimitException $e) {
            return $this->jsonResponse(['error' => $e->getMessage(), 'retry_after' => $e->retryAfter,
                'retry_at' => $e->retryAt, 'limit' => $e->limit], 429);
        } catch (\Throwable $e) {
            if ($charged) $this->releaseRateLimit('ocr');
            $status = $e instanceof \InvalidArgumentException || $e instanceof \JsonException ? 400
                : (in_array((int) $e->getCode(), [403, 404, 409, 410, 429, 503], true) ? (int) $e->getCode() : 503);
            return $this->jsonResponse($this->errorData($e, 'レイアウトを使った文字認識を開始できません。'), $status);
        }
    }

    public function cacheAction()
    {
        try {
            // The cache is shared across sites. Site administrators and
            // editorial contributors cannot change it through this endpoint.
            $identity = $this->cacheAdministrator();
            if (!$identity) {
                throw new \RuntimeException('共有キャッシュの操作には全体管理者の権限が必要です。', 403);
            }
            if (!$this->enabled()) {
                throw new \RuntimeException('このサイトでは閲覧支援を公開していません。', 404);
            }
            $body = $this->requirePost();
            if (count($body) !== 4 || array_diff(array_keys($body), ['id', 'target', 'action', 'base_revision'])
                || !is_string($body['id'] ?? null) || !is_int($body['base_revision'] ?? null)
                || !in_array($body['target'] ?? null, ['transcription', 'translation'], true)
                || !in_array($body['action'] ?? null, ['delete', 'regenerate'], true)) {
                throw new \InvalidArgumentException('キャッシュ操作の指定が不正です。');
            }
            if ($body['target'] === 'translation' && !$this->enabled(true)) {
                throw new \RuntimeException('このサイトでは機械現代語訳を公開していません。', 403);
            }
            $doc = $this->readPublicDocument($body['id']);
            if (($doc['workflow'] ?? '') !== 'assist') {
                throw new \RuntimeException('確認・公開用のデータはキャッシュ操作の対象外です。', 409);
            }
            if ($body['target'] === 'translation' && $this->cachePolicy()['translation_mode'] !== 'shared') {
                throw new \RuntimeException('機械現代語訳は閲覧ごとの一時結果として扱います。共有キャッシュはありません。', 403);
            }
            // Maintenance always uses the library's local engine, independently
            // of the visitor's provider/key and hourly generation allowance.
            $updated = $this->decode($this->upstream('POST', 'documents/' . $doc['id'] . '/cache', [
                'target' => $body['target'], 'action' => $body['action'],
                'base_revision' => $body['base_revision'],
                'actor' => ['id' => (int) $identity->getId(), 'name' => (string) $identity->getName(),
                    'role' => (string) $identity->getRole()],
            ] + ($body['target'] === 'translation' && $body['action'] === 'regenerate' ? $this->wordHintFields($doc) : [])));
            return $this->jsonResponse($this->publicData($updated), $body['action'] === 'regenerate' ? 202 : 200);
        } catch (\JsonException | \InvalidArgumentException $e) {
            return $this->jsonResponse(['error' => $e->getMessage()], 400);
        } catch (\Throwable $e) {
            $status = in_array((int) $e->getCode(), [403, 404, 409, 410, 429, 503], true) ? (int) $e->getCode() : 503;
            return $this->jsonResponse(['error' => $e->getMessage() ?: 'キャッシュを変更できません。'], $status);
        }
    }

    public function runAction()
    {
        try {
            if (!$this->enabled()) {
                throw new \RuntimeException('このサイトでは閲覧支援を公開していません。', 404);
            }
            $body = $this->requirePost();
            $operation = (string) ($body['operation'] ?? '');
            if (!in_array($operation, ['recognize', 'translate'], true)) {
                throw new \InvalidArgumentException('処理の指定が不正です。');
            }
            if ($operation === 'translate' && !$this->enabled(true)) {
                throw new \RuntimeException('このサイトでは機械現代語訳を公開していません。', 403);
            }
            if ($operation === 'translate' && !VisitorLlmPolicy::allowsLocal(VisitorLlmPolicy::load($this->services()->get('Omeka\Settings')))) {
                throw new \RuntimeException('管理者の設定により、公開画面ではローカルLLMを利用できません。', 403);
            }
            $doc = $this->readPublicDocument((string) ($body['id'] ?? ''));
            $privateTranslation = $operation === 'translate' && ($this->cachePolicy()['translation_mode'] === 'private'
                || ($doc['source']['cache_scope'] ?? 'shared') !== 'shared'
                || ($doc['workflow'] ?? 'editorial') === 'editorial');
            if ($privateTranslation && ($doc['workflow'] ?? '') !== 'assist_translation'
                && (($doc['workflow'] ?? 'editorial') !== 'editorial' || empty($doc['translation']))) {
                $scope = $this->readingScope();
                $this->rateLimit('translation');
                try {
                    $response = $this->upstream('POST', 'documents/' . $doc['id'] . '/private-translation', [
                        'scope' => $scope, 'base_revision' => (int) $doc['revision'],
                        'request_scope' => $this->requestScope(),
                    ] + $this->wordHintFields($doc));
                    $personal = $this->decode($response);
                    if ($response->getStatusCode() === 200) {
                        $this->releaseRateLimit('translation');
                    }
                } catch (\Throwable $e) {
                    $this->releaseRateLimit('translation');
                    throw $e;
                }
                return $this->jsonResponse($this->publicData($doc, $personal), 202);
            }
            if (($doc['workflow'] ?? 'editorial') !== 'assist') {
                throw new \RuntimeException('確認済みデータに追加処理はできません。', 409);
            }
            if ($operation === 'recognize' && (!$doc['lines']
                || !array_filter($doc['lines'], static fn ($line) => !array_key_exists('raw', $line)))) {
                throw new \RuntimeException('文字認識を開始できる状態ではありません。', 409);
            }
            if ($operation === 'translate' && (!$doc['lines'] || array_filter($doc['lines'], static fn ($line) => !array_key_exists('raw', $line)))) {
                throw new \RuntimeException('先に文字認識を完了してください。', 409);
            }
            if ($operation === 'translate' && !empty($doc['translation'])) {
                return $this->jsonResponse($this->publicData($doc));
            }
            $doc = $this->submit($doc, $operation, $operation === 'translate' ? 'translation' : null);
            return $this->jsonResponse($this->publicData($doc), 202);
        } catch (PublicRateLimitException $e) {
            return $this->jsonResponse([
                'error' => $e->getMessage(),
                'retry_after' => $e->retryAfter,
                'retry_at' => $e->retryAt,
                'limit' => $e->limit,
            ], 429);
        } catch (\JsonException | \InvalidArgumentException $e) {
            return $this->jsonResponse(['error' => $e->getMessage()], 400);
        } catch (\Throwable $e) {
            $status = in_array((int) $e->getCode(), [403, 404, 409, 410, 429, 503], true) ? (int) $e->getCode() : 503;
            return $this->jsonResponse($this->errorData($e, '処理を開始できません。'), $status);
        }
    }

    public function forgetAction()
    {
        try {
            $body = $this->requirePost();
            if (count($body) !== 1 || !in_array($body['target'] ?? null, ['translation', 'all'], true)) {
                throw new \InvalidArgumentException('消去の指定が不正です。');
            }
            return $this->jsonResponse($this->decode($this->upstream('POST', 'private/forget', [
                'scope' => $this->readingScope(), 'target' => $body['target'],
            ])));
        } catch (\JsonException | \InvalidArgumentException $e) {
            return $this->jsonResponse(['error' => $e->getMessage()], 400);
        } catch (\Throwable $e) {
            $status = in_array((int) $e->getCode(), [403, 404, 410], true) ? (int) $e->getCode() : 503;
            return $this->jsonResponse(['error' => $e->getMessage() ?: '一時結果を消去できません。'], $status);
        }
    }
}
