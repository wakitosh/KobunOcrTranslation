<?php
declare(strict_types=1);

namespace KobunOcrTranslation;

use Laminas\EventManager\Event;
use Laminas\EventManager\SharedEventManagerInterface;
use Laminas\Mvc\MvcEvent;
use Laminas\Mvc\Controller\AbstractController;
use Laminas\Validator\Csrf;
use Laminas\View\Renderer\PhpRenderer;
use Laminas\ServiceManager\ServiceLocatorInterface;
use Omeka\Module\AbstractModule;

class Module extends AbstractModule
{
    public function install(ServiceLocatorInterface $serviceLocator)
    {
        require_once __DIR__ . '/src/ResourcePolicy.php';
        require_once __DIR__ . '/src/WordHintDictionary.php';
        ResourcePolicy::initialize($serviceLocator->get('Omeka\Settings'),
            $serviceLocator->get('Config')['kobun_ocr'] ?? $this->getConfig()['kobun_ocr']);
        WordHintDictionary::install($serviceLocator->get('Omeka\Connection'));
    }

    public function uninstall(ServiceLocatorInterface $serviceLocator)
    {
        require_once __DIR__ . '/src/WordHintDictionary.php';
        WordHintDictionary::uninstall($serviceLocator->get('Omeka\Connection'));
    }

    public function upgrade($oldVersion, $newVersion, ServiceLocatorInterface $serviceLocator)
    {
        $this->install($serviceLocator);
    }

    public function getConfig()
    {
        return include __DIR__ . '/config/module.config.php';
    }

    public function getAutoloaderConfig()
    {
        return ['Laminas\Loader\StandardAutoloader' => ['namespaces' => [
            __NAMESPACE__ => __DIR__ . '/src',
        ]]];
    }

    public function onBootstrap(MvcEvent $event)
    {
        parent::onBootstrap($event);
        $services = $this->getServiceLocator();
        $acl = $services->get('Omeka\Acl');
        $configured = (array) $services->get('Omeka\Settings')->get('kobun_ocr_transcription_roles', []);
        $valid = array_keys($acl->getRoleLabels(true));
        $roles = array_values(array_unique(array_merge(
            ['global_admin', 'site_admin'], array_intersect($configured, $valid)
        )));
        $acl->allow($roles, Controller\WorkspaceController::class);
        // Let this action return a JSON 403 itself instead of an HTML dispatch
        // error. It checks global_admin before any backend access.
        $acl->allow(null, Controller\WorkspaceController::class, 'cache');
        $acl->allow(null, Controller\ReadingController::class);
    }

    public function attachListeners(SharedEventManagerInterface $sharedEventManager): void
    {
        $sharedEventManager->attach(
            'Omeka\Form\SiteSettingsForm',
            'form.add_elements',
            [$this, 'addSiteSettings']
        );
        $sharedEventManager->attach(
            'Omeka\Form\SiteSettingsForm',
            'form.add_input_filters',
            [$this, 'addSiteSettingsFilters']
        );
        // Word-hint dictionary of an item: item forms, batch edits and the item page.
        foreach (['add', 'edit'] as $action) {
            $sharedEventManager->attach('Omeka\Controller\Admin\Item', "view.$action.section_nav", [$this, 'addItemSection']);
            $sharedEventManager->attach('Omeka\Controller\Admin\Item', "view.$action.form.after", [$this, 'renderItemSection']);
        }
        $sharedEventManager->attach('Omeka\Controller\Admin\Item', 'view.show.sidebar', [$this, 'renderItemDictionary']);
        $sharedEventManager->attach('Omeka\Api\Adapter\ItemAdapter', 'api.hydrate.post', [$this, 'validateItemDictionary']);
        foreach (['api.create.post', 'api.update.post'] as $event) {
            $sharedEventManager->attach('Omeka\Api\Adapter\ItemAdapter', $event, [$this, 'saveItemDictionary']);
        }
        $sharedEventManager->attach('Omeka\Api\Adapter\ItemAdapter', 'api.preprocess_batch_update', [$this, 'passBatchDictionary']);
        $sharedEventManager->attach('Omeka\Form\ResourceBatchUpdateForm', 'form.add_elements', [$this, 'addBatchDictionary']);
        $sharedEventManager->attach('Omeka\Form\ResourceBatchUpdateForm', 'form.add_input_filters', [$this, 'addBatchDictionaryFilter']);
    }

    private function canManageDictionaries(): bool
    {
        return WordHintDictionary::canManage($this->getServiceLocator()->get('Omeka\AuthenticationService')->getIdentity());
    }

    public function addItemSection(Event $event): void
    {
        if ($this->canManageDictionaries()) {
            $sections = $event->getParam('section_nav');
            $sections['kobun-ocr-word-hints'] = '古典籍 OCR';
            $event->setParam('section_nav', $sections);
        }
    }

    public function renderItemSection(Event $event): void
    {
        if (!$this->canManageDictionaries()) {
            return;
        }
        $view = $event->getTarget();
        $item = $view->vars('item');
        $current = $item ? WordHintDictionary::forItem($this->getServiceLocator()->get('Omeka\Connection'), (int) $item->id()) : '';
        $selected = $current === '' ? WordHintDictionary::DEFAULT : $current;
        $options = '';
        foreach (WordHintDictionary::options() as $value => $label) {
            $options .= '<option value="' . $view->escapeHtmlAttr($value) . '"' . ($value === $selected ? ' selected' : '') . '>'
                . $view->escapeHtml($label) . '</option>';
        }
        echo '<fieldset id="kobun-ocr-word-hints" class="section" aria-labelledby="kobun-ocr-word-hints-label">'
            . '<legend id="kobun-ocr-word-hints-label">古典籍 OCR・現代語訳</legend>'
            . '<div class="field"><div class="field-meta"><label for="kobun-ocr-word-hint-dictionary">語の手掛かりの辞書</label>'
            . '<div class="field-description">ローカルLLMでこの資料を現代語訳するとき、本文に添える語の手掛かりを作る辞書です。'
            . '資料の時代と文体（文語・口語）に合うものを選びます。未導入の辞書を選んだ場合は既定の辞書を使います。'
            . '変更は新しく作る訳から使い、期限付きで共有している訳は期限が切れるまで残ります。</div></div>'
            . '<div class="inputs"><select id="kobun-ocr-word-hint-dictionary" name="' . WordHintDictionary::FIELD . '">'
            . $options . '</select></div></div></fieldset>';
    }

    public function renderItemDictionary(Event $event): void
    {
        if (!$this->canManageDictionaries()) {
            return;
        }
        $view = $event->getTarget();
        $item = $view->vars('item');
        if (!$item) {
            return;
        }
        $value = WordHintDictionary::forItem($this->getServiceLocator()->get('Omeka\Connection'), (int) $item->id());
        echo '<div class="meta-group"><h4>語の手掛かりの辞書</h4><div class="value">'
            . $view->escapeHtml(WordHintDictionary::label($value)) . '</div></div>';
    }

    public function validateItemDictionary(Event $event): void
    {
        $data = $event->getParam('request')->getContent();
        if (!is_array($data) || !array_key_exists(WordHintDictionary::FIELD, $data) || !$this->canManageDictionaries()) {
            return;
        }
        try {
            WordHintDictionary::validate($data[WordHintDictionary::FIELD]);
        } catch (\InvalidArgumentException $e) {
            $event->getParam('errorStore')->addError(WordHintDictionary::FIELD, $e->getMessage());
        }
    }

    public function saveItemDictionary(Event $event): void
    {
        $data = $event->getParam('request')->getContent();
        // Other roles may edit items but not this setting; their requests leave it unchanged.
        if (!is_array($data) || !array_key_exists(WordHintDictionary::FIELD, $data) || !$this->canManageDictionaries()) {
            return;
        }
        $item = $event->getParam('response')->getContent();
        WordHintDictionary::save($this->getServiceLocator()->get('Omeka\Connection'), (int) $item->getId(), $data[WordHintDictionary::FIELD]);
    }

    public function passBatchDictionary(Event $event): void
    {
        $raw = $event->getParam('request')->getContent();
        if (is_array($raw) && isset($raw[WordHintDictionary::FIELD]) && $raw[WordHintDictionary::FIELD] !== '') {
            $data = $event->getParam('data');
            $data[WordHintDictionary::FIELD] = $raw[WordHintDictionary::FIELD];
            $event->setParam('data', $data);
        }
    }

    public function addBatchDictionary(Event $event): void
    {
        $form = $event->getTarget();
        if ($form->getOption('resource_type') !== 'item' || !$this->canManageDictionaries()) {
            return;
        }
        $form->add([
            'name' => WordHintDictionary::FIELD,
            'type' => 'select',
            'options' => [
                'label' => '語の手掛かりの辞書（古典籍 OCR）',
                'info' => 'ローカルLLMで現代語訳するときに語の手掛かりを作る辞書です。「既定」を選ぶと、資料ごとの設定を消して実行環境の既定の辞書に戻します。',
                'empty_option' => '[変更しない]',
                'value_options' => WordHintDictionary::options(),
            ],
            'attributes' => ['id' => 'kobun-ocr-word-hint-dictionary', 'data-collection-action' => 'replace'],
        ]);
    }

    public function addBatchDictionaryFilter(Event $event): void
    {
        $form = $event->getTarget();
        if ($form->getOption('resource_type') === 'item' && $form->has(WordHintDictionary::FIELD)) {
            $event->getParam('inputFilter')->add(['name' => WordHintDictionary::FIELD, 'required' => false]);
        }
    }

    public function addSiteSettings(Event $event): void
    {
        $form = $event->getTarget();
        $settings = $this->getServiceLocator()->get('Omeka\Settings\Site');
        $groups = $form->getOption('element_groups');
        $groups['kobun_ocr'] = '古典籍 OCR 閲覧支援';
        $form->setOption('element_groups', $groups);
        $form->add([
            'name' => 'kobun_ocr_public_translation_enabled',
            'type' => 'checkbox',
            'options' => [
                'element_group' => 'kobun_ocr',
                'label' => '公開画面で実験的な機械現代語訳を許可',
                'info' => '訳文には「機械生成・未確認」と注意事項を表示します。LLMを停止したままでも翻刻支援は使えます。',
            ],
            'attributes' => ['value' => (int) $settings->get('kobun_ocr_public_translation_enabled', 0)],
        ]);
    }

    public function addSiteSettingsFilters(Event $event): void
    {
        $filter = $event->getParam('inputFilter');
        $filter->add(['name' => 'kobun_ocr_public_translation_enabled', 'required' => false]);
    }

    public function getConfigForm(PhpRenderer $renderer)
    {
        $services = $this->getServiceLocator();
        $acl = $services->get('Omeka\Acl');
        $selected = (array) $services->get('Omeka\Settings')->get('kobun_ocr_transcription_roles', []);
        $scopes = (array) $services->get('Omeka\Settings')->get('kobun_ocr_transcription_scopes', []);
        $selectedModel = (string) $services->get('Omeka\Settings')->get('kobun_ocr_llm_model_profile', 'qwen35-9b-q4km');
        $catalog = json_decode((string) file_get_contents(__DIR__ . '/worker/models.json'), true);
        $models = is_array($catalog['llm'] ?? null) ? $catalog['llm'] : [];
        $html = '<link rel="stylesheet" href="' . $renderer->escapeHtmlAttr($renderer->assetUrl('select-controls.css', 'KobunOcrTranslation')) . '">';
        $html .= $renderer->partial('kobun-ocr-translation/config/visitor-policy', [
            'policy' => VisitorLlmPolicy::load($services->get('Omeka\Settings')),
        ]);
        $modelOptions = '';
        $modelDownloads = '';
        foreach ($models as $model) {
            $id = (string) ($model['id'] ?? '');
            $size = ((int) ($model['size_bytes'] ?? 0)) / 1000000000;
            $modelOptions .= '<option value="' . $renderer->escapeHtmlAttr($id) . '"' . ($id === $selectedModel ? ' selected' : '') . '>'
                . $renderer->escapeHtml((string) ($model['name'] ?? $id) . sprintf('（%.2f GB、%s）', $size, (string) ($model['license'] ?? ''))) . '</option>';
            $modelDownloads .= '<li>' . $renderer->escapeHtml((string) ($model['name'] ?? $id))
                . ': <code>python3 modules/KobunOcrTranslation/worker/assets.py fetch --runtime /path/to/private/runtime --model '
                . $renderer->escapeHtml($id) . '</code></li>';
        }
        $html .= '<fieldset class="kobun-config-controls"><legend>翻刻を修正できる役割と資料範囲</legend>'
            . '<p>グローバル管理者とサイト管理者は常に全資料を扱えます。追加する役割ごとに、Omekaでその利用者が所有する資料だけを許可するか、閲覧できる全資料を許可するかを選びます。</p>';
        foreach ($acl->getRoleLabels(true) as $role => $label) {
            if (in_array($role, ['global_admin', 'site_admin'], true)) {
                continue;
            }
            $id = 'kobun-ocr-role-' . $role;
            $scopeId = 'kobun-ocr-scope-' . $role;
            $scope = ($scopes[$role] ?? 'owned') === 'all' ? 'all' : 'owned';
            $html .= '<div class="field"><div class="field-meta"><label for="' . $renderer->escapeHtmlAttr($id) . '">'
                . '<input type="checkbox" id="' . $renderer->escapeHtmlAttr($id)
                . '" name="kobun_ocr_transcription_roles[]" value="' . $renderer->escapeHtmlAttr($role) . '"'
                . (in_array($role, $selected, true) ? ' checked' : '') . '>'
                . $renderer->escapeHtml($renderer->translate($label)) . '</label></div>'
                . '<div class="inputs"><select id="' . $renderer->escapeHtmlAttr($scopeId)
                . '" name="kobun_ocr_transcription_scopes[' . $renderer->escapeHtmlAttr($role) . ']">'
                . '<option value="owned"' . ($scope === 'owned' ? ' selected' : '') . '>自分が所有する資料のみ</option>'
                . '<option value="all"' . ($scope === 'all' ? ' selected' : '') . '>閲覧できるすべての資料</option>'
                . '</select><p class="explanation">「自分が所有する資料」は、Omekaのアイテム所有者がログイン利用者になっている資料です。</p></div></div>';
        }
        $html .= '<p>追加した役割は、許可範囲内の保存済み作業の閲覧・翻刻修正・履歴確認だけを行えます。資料の新規取込、レイアウト変更、OCR再実行、現代語訳の実行はできません。</p></fieldset>';
        $identity = $services->get('Omeka\AuthenticationService')->getIdentity();
        if ($identity && $identity->getRole() === 'global_admin') {
            $html .= $renderer->partial('kobun-ocr-translation/config/execution-policy', [
                'policy' => ExecutionPolicy::load($services->get('Omeka\Settings')),
            ]);
            $html .= $renderer->partial('kobun-ocr-translation/config/cache-policy', [
                'policy' => ReadingCachePolicy::load($services->get('Omeka\Settings')),
            ]);
            $endpoint = $renderer->url('admin/kobun-ocr', ['action' => 'service']);
            $csrf = (new Csrf(['name' => 'kobun_ocr', 'timeout' => 3600]))->getHash();
            $html .= '<fieldset id="kobun-service-control" data-endpoint="' . $renderer->escapeHtmlAttr($endpoint)
                . '" data-csrf="' . $renderer->escapeHtmlAttr($csrf) . '"><legend>実行サービス</legend>'
                . $renderer->partial('kobun-ocr-translation/config/resource-policy', [
                    'resourcePolicy' => ResourcePolicy::load($services->get('Omeka\Settings')),
                ])
                . '<p>全体管理者のみ操作できます。処理中のジョブがある場合、停止と再起動はできません。</p>'
                . '<div class="kobun-service-row" data-service="worker"><strong>OCR worker</strong> <span class="kobun-service-status" role="status">確認中…</span>'
                . '<span class="kobun-service-actions"><button type="button" data-action="start">起動</button> '
                . '<button type="button" data-action="stop">停止</button> <button type="button" data-action="restart">再起動</button></span></div>'
                . '<div class="kobun-service-row" data-service="llama"><strong>LLMサーバ</strong> <span class="kobun-service-status" role="status">確認中…</span>'
                . '<span class="kobun-service-actions"><button type="button" data-action="start">起動</button> '
                . '<button type="button" data-action="stop">停止</button> <button type="button" data-action="restart">再起動</button></span></div>'
                . '<div class="kobun-service-model"><label for="kobun-ocr-llm-model">起動するモデル</label>'
                . '<select id="kobun-ocr-llm-model" disabled>' . $modelOptions . '</select>'
                . '<p id="kobun-service-model-help">状態を確認しています…</p>'
                . '<p>LLMサーバを停止 → 取得済みモデルを選択 → LLMサーバを起動、の順に操作します。設定フォームの保存は不要です。workerの設定更新と復帰は自動で行います。</p>'
                . '<p>35B-A3Bは推論時に一部のパラメータを使うMoEモデルですが、重み全体を保持するメモリが必要です。設置先の資源上限と訳質・速度を確認してください。</p>'
                . '<details><summary>未取得モデルの導入方法</summary>'
                . '<p>初回の取得・実行環境の構築はサーバ管理者が行います。モデルは設定保存や起動操作ではダウンロードしません。実際の非公開ランタイムのパスを指定してください。</p>'
                . '<ul>' . $modelDownloads . '</ul></details></div>'
                . '<p><button type="button" id="kobun-service-refresh">状態を更新</button></p>'
                . '<p id="kobun-service-message" role="status" aria-live="polite"></p></fieldset>'
                . '<link rel="stylesheet" href="' . $renderer->escapeHtmlAttr($renderer->assetUrl('service-control.css', 'KobunOcrTranslation')) . '">'
                . '<script defer src="' . $renderer->escapeHtmlAttr($renderer->assetUrl('service-control.js', 'KobunOcrTranslation')) . '"></script>';
        }
        return $html;
    }

    public function handleConfigForm(AbstractController $controller)
    {
        $services = $this->getServiceLocator();
        $acl = $services->get('Omeka\Acl');
        $submitted = $controller->params()->fromPost('kobun_ocr_transcription_roles', []);
        try {
            $policy = VisitorLlmPolicy::validate($controller->params()->fromPost(VisitorLlmPolicy::SETTING, []));
            $identity = $services->get('Omeka\AuthenticationService')->getIdentity();
            $cachePolicy = $identity && $identity->getRole() === 'global_admin'
                ? ReadingCachePolicy::validate($controller->params()->fromPost(ReadingCachePolicy::SETTING, [])) : null;
            $executionPolicy = $identity && $identity->getRole() === 'global_admin'
                ? ExecutionPolicy::validate($controller->params()->fromPost(ExecutionPolicy::SETTING,
                    ExecutionPolicy::load($services->get('Omeka\Settings')))) : null;
            $resources = $controller->params()->fromPost(ResourcePolicy::SETTING);
            $resourcePolicy = $identity && $identity->getRole() === 'global_admin' && $resources !== null
                ? ResourcePolicy::fromForm($resources) : null;
        } catch (\InvalidArgumentException $e) {
            $controller->messenger()->addError($e->getMessage());
            return false;
        }
        if ($resourcePolicy !== null) {
            try {
                ResourcePolicy::contact($services->get('Config')['kobun_ocr'], $resourcePolicy);
            } catch (\Throwable $e) {
                $controller->messenger()->addError($e->getMessage());
                return false;
            }
            $services->get('Omeka\Settings')->set(ResourcePolicy::SETTING, $resourcePolicy);
        }
        $submitted = is_array($submitted) ? $submitted : [];
        $valid = array_diff(array_keys($acl->getRoleLabels(true)), ['global_admin', 'site_admin']);
        $roles = array_values(array_intersect($valid, $submitted));
        $submittedScopes = $controller->params()->fromPost('kobun_ocr_transcription_scopes', []);
        $submittedScopes = is_array($submittedScopes) ? $submittedScopes : [];
        $scopes = [];
        foreach ($roles as $role) {
            $scopes[$role] = ($submittedScopes[$role] ?? 'owned') === 'all' ? 'all' : 'owned';
        }
        $services->get('Omeka\Settings')->set('kobun_ocr_transcription_roles', $roles);
        $services->get('Omeka\Settings')->set('kobun_ocr_transcription_scopes', $scopes);
        $services->get('Omeka\Settings')->set(VisitorLlmPolicy::SETTING, $policy);
        if ($executionPolicy !== null) {
            $services->get('Omeka\Settings')->set(ExecutionPolicy::SETTING, $executionPolicy);
            try {
                $status = ExecutionPolicy::synchronize($services->get('Config')['kobun_ocr'], $executionPolicy);
                if (!empty($status['llm_restart_required'])) {
                    $controller->messenger()->addWarning('同時実行設定を保存しました。処理完了後にLLMサーバを再起動すると、LLMの起動枠も反映されます。');
                }
            } catch (\Throwable $e) {
                $controller->messenger()->addWarning('同時実行設定は保存しました。worker起動後、次の実行サービスの状態確認または処理要求で反映します。');
            }
        }
        if ($cachePolicy !== null) {
            $services->get('Omeka\Settings')->set(ReadingCachePolicy::SETTING, $cachePolicy);
            try {
                ReadingCachePolicy::synchronize($services->get('Config')['kobun_ocr'], $cachePolicy);
            } catch (\Throwable $e) {
                $controller->messenger()->addWarning('一時保存設定は保存しました。worker起動後、次の閲覧支援要求で反映します。');
            }
        }
        return true;
    }
}
