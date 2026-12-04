// Relative module imports do not inherit Omeka's version query from reading.js.
const assetVersion = new URL(import.meta.url).search;
const [{ mountReadingWindow }, { llmState, subscribeLlm, mountLlmSettings, providerNames, confirmCommercial, translateCommercial, visitorLlmPolicy, publicReadingError, remainingTimeText }] =
  await Promise.all([import(`./reading-window.js${assetVersion}`), import(`./dist/llm.js${assetVersion}`)]);

(() => {
  'use strict';
  const labels = { layout: '画像内の行を検出しています', recognize: '文字を読み取っています', ocr: '翻刻を再生成しています', translate: '現代語訳を作っています' };

  const appendTranscription = (paragraph, text) => {
    // Decorate plain-text annotations without changing selectable source text.
    const closes = new Map(), opens = [], tokens = [];
    for (let index = 0; index < text.length; index++) {
      if (text[index] === '(') opens.push(index);
      else if (text[index] === ')' && opens.length) closes.set(opens.pop(), index);
    }
    const prefix = /([\^_])\(/g;
    let match, cursor = 0;
    while ((match = prefix.exec(text))) {
      const end = closes.get(match.index + 1);
      if (end === undefined) continue;
      tokens.push({ start: match.index, end: match.index + 1, side: match[1] === '^' ? 'right' : 'left' });
      prefix.lastIndex = end + 1;
    }
    for (const note of text.matchAll(/〈頭注(?=[^〈〉]*〉)/g)) {
      tokens.push({ start: note.index + 1, end: note.index + 3, headnote: true });
    }
    for (const token of tokens.sort((a, b) => a.start - b.start)) {
      paragraph.append(document.createTextNode(text.slice(cursor, token.start)));
      if (token.headnote) {
        const label = document.createElement('sup');
        label.className = 'kobun-reading__headnote-label';
        label.textContent = '頭注';
        paragraph.append(label);
        cursor = token.end;
        continue;
      }
      const marker = document.createElement('span');
      const side = token.side;
      marker.className = `kobun-reading__ruby-marker is-${side}`;
      marker.setAttribute('role', 'img');
      marker.setAttribute('aria-label', side === 'right' ? '右ルビ' : '左ルビ');
      marker.title = side === 'right' ? '右ルビ（横書きでは上側）' : '左ルビ（横書きでは下側）';
      const source = document.createElement('span');
      source.className = 'kobun-reading__ruby-source';
      source.setAttribute('aria-hidden', 'true');
      source.textContent = text.slice(token.start, token.end);
      marker.append(source);
      paragraph.append(marker);
      cursor = token.end;
    }
    paragraph.append(document.createTextNode(text.slice(cursor)));
  };

  const canvasId = canvas => String(canvas?.id || canvas?.['@id'] || '');
  const serviceId = canvas => {
    const body = canvas?.items?.[0]?.items?.[0]?.body || canvas?.images?.[0]?.resource || {};
    const service = Array.isArray(body.service) ? body.service[0] : body.service;
    return String(service?.id || service?.['@id'] || '').replace(/\/$/, '');
  };
  const manifestCanvases = manifest => {
    if (Array.isArray(manifest?.items)) return manifest.items;
    if (Array.isArray(manifest?.sequences?.[0]?.canvases)) return manifest.sequences[0].canvases;
    return [];
  };
  const viewerSnapshot = () => {
    for (const node of document.querySelectorAll('.mirador.viewer')) {
      const store = window.miradors?.[node.id]?.store;
      if (!store?.getState) continue;
      const state = store.getState();
      const windowId = Object.keys(state.windows || {})[0];
      const viewerWindow = windowId ? state.windows[windowId] : null;
      if (!viewerWindow) continue;
      const manifestId = viewerWindow.manifestId || viewerWindow.loadedManifest;
      const entry = state.manifests?.[manifestId];
      return { store, current: String(viewerWindow.canvasId || ''), canvases: manifestCanvases(entry?.json || entry) };
    }
    return null;
  };

  document.querySelectorAll('.kobun-reading:not([data-ready])').forEach(root => {
    root.dataset.ready = '1';
    const get = name => root.querySelector(`.kobun-reading__${name}`);
    const pages = JSON.parse(root.dataset.pages || '[]');
    const translationEnabled = root.dataset.translation === '1';
    const startButton = get('start'), message = get('message');
    const startLabel = startButton.textContent;
    const dialog = get('dialog'), quality = get('quality'), transcription = get('transcription');
    const editorLink = get('editor-link');
    const clearTranscription = (text = '') => {
      transcription.className = 'kobun-reading__transcription';
      transcription.textContent = text;
    };
    const translation = get('translation'), translationEmpty = get('translation-empty');
    const translationEmptyMessage = get('translation-empty-message');
    const warnings = get('warnings'), translateButton = get('translate'), state = get('state');
    const progress = get('progress'), model = get('model'), responsibility = get('responsibility');
    const attribution = get('attribution'), attributionList = attribution.querySelector('dl');
    const cacheControls = get('cache'), cacheMessage = get('cache-message');
    const retention = get('retention');
    const cacheButtons = [...root.querySelectorAll('[data-cache-target]')];
    const readingWindow = mountReadingWindow(dialog);
    const tabs = [...root.querySelectorAll('.kobun-reading__tab')];
    const panels = [...root.querySelectorAll('.kobun-reading__tabpanel')];
    let selectedPage = null, current = null, timer = null, advancing = false, unsubscribe = null;
    let externalAbort = null, privateTranslation = null;
    let requestEpoch = 0, cacheBusy = false, cacheJob = null;
    let localTranslationId = null, localResultId = null;
    const layoutButton = get('adjust-layout'), layoutHost = get('layout-editor'), layoutStatus = get('layout-status');
    let layoutEditor = null, layoutBlob = null, layoutLoading = false, layoutSaving = false, layoutToken = 0;
    function cleanupLayout() {
      layoutToken++;
      if (layoutEditor) layoutEditor.destroy();
      layoutEditor = null;
      if (layoutBlob) URL.revokeObjectURL(layoutBlob);
      layoutBlob = null; layoutLoading = false; layoutSaving = false;
      if (layoutHost) { layoutHost.hidden = true; layoutHost.replaceChildren(); }
      root.classList.remove('is-layout-editing');
      if (layoutStatus) { layoutStatus.hidden = true; layoutStatus.textContent = ''; }
    }
    function leaveLayout() {
      if (layoutSaving) return false;
      if (layoutEditor?.isDirty() && !window.confirm('未保存のレイアウト変更を破棄して、結果に戻りますか？')) return false;
      cleanupLayout(); activateTab('transcription'); renderCacheControls(current);
      return true;
    }
    let policy;
    try { policy = visitorLlmPolicy(JSON.parse(root.dataset.llmPolicy)); }
    catch { policy = visitorLlmPolicy(null); }
    let settingsReadOnly = null, unmountSettings = null;
    const renderSettings = readOnly => {
      if (!translationEnabled || settingsReadOnly === readOnly) return;
      if (unmountSettings) unmountSettings();
      settingsReadOnly = readOnly;
      const host = get('llm-settings');
      host.hidden = false;
      // Published translations need no generation settings. Keep only the
      // existing credential cleanup UI for visitors on shared devices.
      unmountSettings = mountLlmSettings(host, readOnly ? { ...policy, form_enabled: false } : policy);
    };
    const hasPublishedTranslation = data => data?.quality === 'published' && data.translation_scope !== 'private' && !!data.translation?.text?.trim();
    renderSettings(false);
    const externalStatus = get('external-status'), cancelTranslation = get('cancel-translation'), clearPrivate = get('clear-private');
    const cancelExternal = () => { if (externalAbort) externalAbort.abort(); externalAbort = null; };
    const renderCacheControls = data => {
      const busy = cacheBusy || advancing || !!externalAbort || layoutLoading || !!layoutEditor || ['queued', 'running'].includes(data?.job?.status);
      if (layoutButton) {
        layoutButton.hidden = !(data?.can_adjust_layout && data.quality === 'machine' && root.dataset.layout);
        layoutButton.disabled = busy;
      }
      if (data) {
        startButton.disabled = busy || !selectedPage;
        if (translateButton) translateButton.disabled = busy;
      }
      if (!cacheControls) return;
      cacheControls.hidden = !(data?.can_manage_cache && data.quality === 'machine' && root.dataset.cache);
      const translationCache = data?.can_manage_translation_cache ?? (data?.translation_scope === undefined);
      root.querySelectorAll('[data-translation-cache]').forEach(node => { node.hidden = !translationCache; });
      cacheButtons.forEach(button => {
        const target = button.dataset.cacheTarget, deleting = button.dataset.cacheAction === 'delete';
        const recognized = data?.lines?.length && data.lines.some(line => line.text?.trim());
        button.disabled = busy || cacheControls.hidden || (target === 'translation'
          ? !translationCache || !data?.translation_available || (deleting ? !data.translation : !recognized)
          : deleting && !data?.lines?.length);
      });
    };

    const request = async (url, body) => {
      const response = await fetch(url, {
        method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store',
        headers: { 'X-Kobun-Reading': root.dataset.reading,
          ...(body ? { 'Content-Type': 'application/json', 'X-Kobun-CSRF': root.dataset.csrf } : {}) },
        body: body ? JSON.stringify(body) : undefined
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(data.error || `通信に失敗しました (${response.status})`);
        error.retryAfter = Number(data.retry_after || 0);
        error.retryAt = Number(data.retry_at || 0);
        error.expired = response.status === 404 || response.status === 410;
        error.busyReason = data.error_reason;
        throw error;
      }
      return data;
    };
    const stop = () => { if (timer) window.clearTimeout(timer); timer = null; };
    const closeDialog = () => {
      if ((layoutEditor || layoutLoading) && !leaveLayout()) return;
      readingWindow.save();
      if (dialog.open && dialog.close) dialog.close();
      else dialog.removeAttribute('open');
    };
    const openDialog = () => {
      if (dialog.open) return;
      if (dialog.show) dialog.show();
      else dialog.setAttribute('open', '');
      readingWindow.restore();
    };
    const setState = (text, className = 'kobun-reading__state') => {
      state.textContent = text; state.title = text; state.className = className;
    };
    const setProgress = text => {
      progress.hidden = !text;
      progress.querySelector('b').textContent = text;
    };
    const activateTab = name => {
      if (name === 'translation' && !translationEnabled) name = 'transcription';
      root.dataset.activeTab = name;
      tabs.forEach(tab => {
        const active = tab.dataset.tab === name;
        tab.classList.toggle('is-active', active);
        tab.setAttribute('aria-selected', String(active));
      });
      panels.forEach(panel => { panel.hidden = panel.dataset.panel !== name; });
      get('modal-title').textContent = name === 'translation' ? '現代語訳' : '翻刻';
    };
    const resetResult = () => {
      cleanupLayout();
      if (current && root.dataset.forget) void request(root.dataset.forget, { target: 'all' }).catch(() => {});
      // Each canvas gets a new nonce. A delayed cleanup for the previous
      // canvas cannot delete the next canvas's private work.
      if (window.crypto?.getRandomValues) root.dataset.reading = [...crypto.getRandomValues(new Uint8Array(32))]
        .map(value => value.toString(16).padStart(2, '0')).join('');
      requestEpoch++; cacheBusy = false; cacheJob = null;
      localTranslationId = null; localResultId = null;
      if (cacheMessage) cacheMessage.textContent = '';
      renderCacheControls(null);
      cancelExternal(); privateTranslation = null;
      renderSettings(false);
      if (externalStatus) externalStatus.textContent = '';
      stop(); current = null; advancing = false; closeDialog();
      setState('実行前');
      setProgress('');
      if (retention) { retention.hidden = true; retention.textContent = ''; }
      if (model) { model.hidden = true; model.textContent = ''; }
      if (translation) { translation.hidden = true; translation.textContent = ''; warnings.replaceChildren(); }
      clearTranscription();
      responsibility.hidden = true; responsibility.textContent = '';
      attribution.hidden = true; attributionList.replaceChildren();
      message.textContent = ''; startButton.textContent = startLabel;
      startButton.disabled = !selectedPage; activateTab('transcription');
    };
    const choosePage = snapshot => {
      const hashCanvas = () => new URLSearchParams(String(location.hash || '').replace(/^#/, '')).get('canvas') || '';
      const currentCanvas = snapshot.current || hashCanvas();
      let index = snapshot.canvases.findIndex(canvas => canvasId(canvas) === currentCanvas);
      if (index < 0 && !currentCanvas && snapshot.canvases.length) index = 0;
      let next = index >= 0 ? pages[index] : null;
      if (index >= 0) {
        const service = serviceId(snapshot.canvases[index]);
        next = pages.find(page => String(page.service || '').replace(/\/$/, '') === service) || next;
      }
      if (!next) {
        if (selectedPage) { selectedPage = null; resetResult(); }
        if (editorLink) { editorLink.hidden = true; editorLink.removeAttribute('href'); }
        startButton.disabled = true;
        message.textContent = '現在のcanvasに対応するOCR対象画像が見つかりません。'; return;
      }
      if (selectedPage?.id !== next.id) {
        selectedPage = next; resetResult();
      }
      if (editorLink) {
        const url = new URL(root.dataset.editor, location.href);
        url.searchParams.set('media_id', String(next.id));
        editorLink.href = url.href;
        editorLink.hidden = false;
      }
      startButton.disabled = false;
    };
    const attachViewer = () => {
      const snapshot = viewerSnapshot();
      if (!snapshot) return false;
      choosePage(snapshot);
      unsubscribe = snapshot.store.subscribe(() => {
        const next = viewerSnapshot();
        if (next) choosePage(next);
      });
      return true;
    };
    let viewerAttempts = 0;
    const viewerTimer = window.setInterval(() => {
      viewerAttempts += 1;
      if (attachViewer() || viewerAttempts >= 200) {
        window.clearInterval(viewerTimer);
        if (!selectedPage) {
          message.textContent = 'Miradorの読み込み後にページを再表示してください。';
        }
      }
    }, 150);

    const showError = (error, translation = false) => {
      stop(); advancing = false; setProgress('');
      if (['queue_full', 'session_busy'].includes(error.busyReason)) {
        message.textContent = error.message;
        setState(error.busyReason === 'session_busy' ? '別のページを処理中' : '混雑中');
        setProgress(error.message);
        startButton.textContent = startLabel; startButton.disabled = !selectedPage;
        if (translateButton) translateButton.disabled = false;
        return;
      }
      if (error.expired) {
        localTranslationId = null;
        message.textContent = '一時的な結果は期限切れ、または削除されています。「このページを翻刻する」からもう一度実行できます。';
        setState('一時結果の期限切れ'); startButton.disabled = !selectedPage; startButton.textContent = startLabel;
        return;
      }
      if (error.retryAfter > 0) {
        const retryTime = error.retryAt > 0
          ? new Date(error.retryAt * 1000).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
          : '';
        message.textContent = `${publicReadingError(error, translation)}${retryTime ? ` 再試行の目安は${retryTime}です。` : ''}`;
        setState('利用上限'); startButton.disabled = true;
        startButton.textContent = retryTime ? `${retryTime}以降に再試行` : startLabel;
        timer = window.setTimeout(() => {
          timer = null; setState('実行前');
          message.textContent = '再度ご利用いただけます。'; startButton.textContent = startLabel;
          startButton.disabled = !selectedPage;
        }, error.retryAfter * 1000);
        return;
      }
      startButton.textContent = startLabel; startButton.disabled = !selectedPage;
      message.textContent = publicReadingError(error, translation); setState('利用できません');
    };
    const run = async operation => {
      if (!current || advancing) return;
      const epoch = requestEpoch, id = current.id;
      advancing = true;
      try { const data = await request(root.dataset.run, { id, operation }); if (epoch === requestEpoch) render(data); }
      catch (error) { if (epoch === requestEpoch) showError(error, operation === 'translate'); }
      finally { if (epoch === requestEpoch) { advancing = false; renderCacheControls(current); } }
    };
    const poll = async () => {
      if (!current) return;
      const epoch = requestEpoch, id = current.id, translating = current.job?.operation === 'translate';
      const personalQuery = localTranslationId ? `&translation_id=${encodeURIComponent(localTranslationId)}` : '';
      try { const data = await request(`${root.dataset.status}?id=${encodeURIComponent(id)}${personalQuery}`); if (epoch === requestEpoch) render(data); }
      catch (error) { if (epoch === requestEpoch) showError(error, translating); }
    };
    const render = data => {
      stop(); current = data;
      if (data.translation_request_id) localTranslationId = data.translation_request_id;
      const publishedTranslation = hasPublishedTranslation(data);
      if (publishedTranslation) {
        if (localTranslationId && root.dataset.forget) void request(root.dataset.forget, { target: 'translation' }).catch(() => {});
        localTranslationId = null;
        cancelExternal(); privateTranslation = null;
        if (externalStatus) externalStatus.textContent = '';
      }
      renderSettings(publishedTranslation);
      if (privateTranslation && privateTranslation.input !== data.transcription) privateTranslation = null;
      const active = ['queued', 'running'].includes(data.job?.status);
      if (!active && data.translation_scope === 'private' && data.translation?.text && data.translation_request_id !== localResultId) {
        localResultId = data.translation_request_id;
        privateTranslation = { ...data.translation, input: data.transcription, local: true };
        if (externalStatus) externalStatus.textContent = 'この画面を開いている間だけ表示する、自分用の機械訳です。他の訪問者には共有されません。';
      }
      if (retention) {
        const privateResult = !!privateTranslation || data.translation_scope === 'private' && !!data.translation_request_id;
        retention.hidden = data.quality === 'published' && !privateResult;
        const expiry = data.ocr_expires_at ? new Date(data.ocr_expires_at * 1000).toLocaleString('ja-JP') : '';
        retention.textContent = data.visitor_layout
          ? `調整後の翻刻は、この閲覧画面だけの自分用の一時結果です。他の訪問者には共有されません。${expiry ? `一時保存の期限: ${expiry}。` : ''}`
          : privateResult
          ? '自分用の現代語訳は、この閲覧画面だけの一時的な支援情報です。図書館の確認済みデータとして登録されません。'
          : `機械翻刻は閲覧支援のための一時的な結果です。${expiry ? `一時保存の期限: ${expiry}。` : ''}`;
      }
      renderCacheControls(data);
      if (cacheJob?.id === data.id && !active) {
        const name = cacheJob.target === 'transcription' ? '機械翻刻' : '機械現代語訳';
        cacheMessage.textContent = data.job?.status === 'error'
          ? `${name}の再生成に失敗しました。以前の結果を保持しています。${publicReadingError(data.job.error, cacheJob.target === 'translation')}`
          : `${name}の共有キャッシュを再生成しました。`;
        cacheJob = null;
      }
      startButton.textContent = startLabel;
      startButton.disabled = active || cacheBusy || !!externalAbort || layoutLoading || !!layoutEditor || !selectedPage;
      setState(data.label, `kobun-reading__state is-${data.quality}`);
      quality.textContent = data.quality === 'published'
        ? '図書館で内容を確認し、公開したデータです。'
        : '機械が生成した未確認の読み取り結果です。';
      if (privateTranslation) quality.textContent = data.quality === 'published'
        ? '翻刻は図書館が確認・公開したデータです。自分用の現代語訳は機械生成・未確認です。'
        : '翻刻と自分用の現代語訳は機械生成・未確認です。';
      responsibility.hidden = !data.transcription_credit;
      responsibility.textContent = data.transcription_credit ? `翻刻責任者: ${data.transcription_credit}` : '';
      const metadata = data.transcription_metadata || {};
      const rightsLabels = {
        copyrighted: '著作権あり', not_asserted: '翻刻本文について著作権を主張しない',
        undetermined: '権利状態を確認中', other: 'その他・個別条件',
      };
      const journal = [metadata.journal_title, metadata.journal_issue, metadata.publication_date || metadata.publication_year,
      metadata.publication_pages ? `pp. ${metadata.publication_pages}` : ''].filter(Boolean).join(' · ');
      const entries = [
        ['成果名', metadata.title], ['作成者', metadata.contributors], ['作成者識別子', metadata.contributor_identifiers],
        ['所属', metadata.affiliation], ['役割・分担', metadata.contribution_note], ['掲載誌', journal],
        ['雑誌識別子', metadata.journal_identifiers], ['発行主体', metadata.publisher],
        ['DOI／恒久識別子', metadata.doi], ['掲載先', metadata.publication_url, metadata.publication_url],
        ['権利状態', rightsLabels[metadata.rights_status] || ''], ['権利者', metadata.rights_holder],
        ['権利に関する説明', metadata.rights_statement],
        ['利用条件', metadata.license_label || metadata.license_url, metadata.license_url],
        ['推奨引用', metadata.citation],
      ].filter(entry => entry[1]);
      attributionList.replaceChildren(...entries.flatMap(([label, value, url]) => {
        const term = document.createElement('dt'); term.textContent = label;
        const description = document.createElement('dd');
        if (url) {
          const link = document.createElement('a'); link.href = url; link.textContent = value;
          link.target = '_blank'; link.rel = 'noopener noreferrer'; description.append(link);
        } else description.textContent = value;
        return [term, description];
      }));
      attribution.hidden = entries.length === 0;
      const failed = data.job?.status === 'error';
      const translationFailed = failed && data.job.operation === 'translate';
      if (failed && !translationFailed) message.textContent = publicReadingError(data.job.error, false);
      if (failed && data.can_adjust_layout) openDialog();
      if (active) {
        const queued = data.job.status === 'queued';
        const ahead = Math.max(0, Number(data.job.jobs_ahead || 0));
        const remaining = queued ? null : remainingTimeText(data.job.progress);
        message.textContent = queued ? (ahead ? `処理待ち（前に${ahead}件）` : '処理の開始を待っています…')
          : `${labels[data.job.phase || data.job.operation] || '処理しています'}${remaining ? `（${remaining}）` : ''}…`;
        setState(queued ? '処理待ち' : '処理中');
        setProgress(message.textContent);
        if (data.job.operation === 'translate' && translationEnabled) {
          openDialog(); activateTab('translation');
        }
        timer = window.setTimeout(poll, 1500); return;
      }
      setProgress(externalAbort ? '商用LLMで現代語訳を生成しています…' : '');
      if (data.quality === 'machine' && data.status === 'layout' && data.layout_line_count !== 0) {
        message.textContent = '文字認識に進みます…'; void run('recognize'); return;
      }
      if (data.lines.length) {
        const writingDirection = data.writing_direction === 'vertical' ? 'vertical' : 'horizontal';
        const readingDirection = data.reading_direction === 'rtl' ? 'rtl' : 'ltr';
        transcription.className = `kobun-reading__transcription is-${writingDirection} reading-${readingDirection}`;
        transcription.replaceChildren(...data.lines.map(line => {
          const p = document.createElement('p');
          p.className = `is-${line.direction === 'vertical' ? 'vertical' : 'horizontal'}`;
          appendTranscription(p, line.text || '（判読結果なし）');
          return p;
        }));
        if (!failed || translationFailed) message.textContent = data.quality === 'published' ? '確認済みの内容を表示しました。' : '機械翻刻を表示しました。';
        openDialog();
      } else {
        clearTranscription('機械翻刻は保存されていません。');
        if (!failed) message.textContent = data.layout_line_count === 0 && data.can_adjust_layout
          ? '行枠がありません。「レイアウトを調整」から行枠を追加できます。'
          : 'このページの機械翻刻は保存されていません。翻刻ボタンから再生成できます。';
        if (data.can_adjust_layout) openDialog();
      }
      if (translationEnabled) {
        const shownTranslation = privateTranslation || data.translation;
        warnings.replaceChildren();
        if (shownTranslation?.text) {
          translation.hidden = false; translation.textContent = shownTranslation.text; translationEmpty.hidden = true;
          const methodLabel = shownTranslation.method === 'manual' ? '作成方法: 管理者による入力'
            : shownTranslation.model ? `使用モデル: ${shownTranslation.model}${shownTranslation.provider ? ` · ${providerNames[shownTranslation.provider] || shownTranslation.provider}` : ''}${shownTranslation.human_edited ? ' · 管理者による修正あり' : ''}` : '';
          model.hidden = !methodLabel;
          model.textContent = methodLabel;
          shownTranslation.warnings?.forEach(text => {
            const p = document.createElement('p'); p.className = 'kobun-reading__warning'; p.textContent = text; warnings.append(p);
          });
          if (data.job?.operation === 'translate' && !failed) activateTab('translation');
        } else {
          translation.hidden = true; translation.textContent = ''; translationEmpty.hidden = false;
          translationEmptyMessage.textContent = '現代語訳は保存されていません。';
          model.hidden = true; model.textContent = '';
        }
        if (translationFailed && (!privateTranslation || data.translation_scope === 'private') && !externalAbort) {
          const p = document.createElement('p'); p.className = 'kobun-reading__warning';
          p.textContent = `前回の現代語訳の作成に失敗しました。${publicReadingError(data.job.error)}`;
          warnings.prepend(p);
        }
      }
      if (translateButton) {
        const state = llmState(policy), commercial = state.provider !== 'local';
        const localPrivate = data.translation_scope === 'private' || data.quality === 'published' && !publishedTranslation;
        translateButton.hidden = !(!publishedTranslation && data.lines.length && data.translation_available && (commercial || localPrivate || (data.quality === 'machine' && !data.translation)));
        translateButton.disabled = cacheBusy || !!externalAbort || layoutLoading || !!layoutEditor || active;
        translateButton.textContent = commercial ? `${providerNames[state.provider]}で${privateTranslation ? '訳を作り直す' : '自分用の現代語訳を作る'}`
          : localPrivate ? `${privateTranslation ? '自分用の訳を作り直す' : '自分用の現代語訳を作る'}` : '実験的な現代語訳を作る';
        cancelTranslation.hidden = !externalAbort;
        clearPrivate.hidden = !privateTranslation;
        clearPrivate.disabled = cacheBusy || !!externalAbort || active;
      }
    };

    layoutButton?.addEventListener('click', async () => {
      if (!current?.can_adjust_layout || current.quality !== 'machine' || layoutLoading || layoutEditor
        || cacheBusy || advancing || externalAbort || ['queued', 'running'].includes(current.job?.status)) return;
      const epoch = requestEpoch, token = ++layoutToken, id = current.id, nonce = root.dataset.reading;
      layoutLoading = true; renderCacheControls(current);
      layoutStatus.hidden = false; layoutStatus.textContent = 'レイアウトと画像を読み込んでいます…';
      try {
        const css = new URL(`./dist/workspace.css${assetVersion}`, import.meta.url).href;
        const loadCss = new Promise((resolve, reject) => {
          let link = document.querySelector('link[data-kobun-layout-style]');
          if (link?.sheet) { resolve(); return; }
          const fresh = !link;
          if (fresh) { link = document.createElement('link'); link.rel = 'stylesheet'; link.href = css; link.dataset.kobunLayoutStyle = ''; }
          link.addEventListener('load', resolve, { once: true });
          link.addEventListener('error', () => { link.remove(); reject(new Error('レイアウト画面を読み込めません。ページを再読み込みしてください。')); }, { once: true });
          if (fresh) document.head.append(link);
        });
        const [layout, { mountPublicLayout }] = await Promise.all([
          request(root.dataset.layout, { id, base_revision: current.revision }), import(`./dist/public-layout.js${assetVersion}`), loadCss,
        ]);
        if (epoch !== requestEpoch || token !== layoutToken) return;
        const response = await fetch(`${root.dataset.layoutImage}?id=${encodeURIComponent(id)}`, {
          credentials: 'same-origin', cache: 'no-store', headers: { 'X-Kobun-Reading': nonce },
        });
        if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || '画像を読み込めません。結果を開き直してください。');
        const url = URL.createObjectURL(await response.blob());
        if (epoch !== requestEpoch || token !== layoutToken) { URL.revokeObjectURL(url); return; }
        layoutBlob = url; layoutHost.hidden = false; layoutStatus.hidden = true;
        activateTab('transcription'); root.classList.add('is-layout-editing'); get('modal-title').textContent = 'レイアウト調整';
        get('window-body').scrollTop = 0;
        layoutEditor = mountPublicLayout(layoutHost, layout, { imageUrl: url,
          onCancel: () => { if (leaveLayout()) layoutButton.focus(); },
          onSubmit: async body => {
            layoutSaving = true;
            try {
              const data = await request(root.dataset.layoutRecognize, body);
              if (epoch !== requestEpoch || token !== layoutToken) return;
              cancelExternal(); privateTranslation = null; localTranslationId = null; localResultId = null;
              cleanupLayout(); clearTranscription(); activateTab('transcription'); render(data);
            } catch (error) { throw new Error(publicReadingError(error, false)); }
            finally { if (epoch === requestEpoch) layoutSaving = false; }
          },
        });
      } catch (error) {
        if (epoch === requestEpoch && token === layoutToken) { layoutStatus.hidden = false; layoutStatus.textContent = publicReadingError(error, false); }
      } finally {
        if (epoch === requestEpoch && token === layoutToken) { layoutLoading = false; renderCacheControls(current); }
      }
    });

    startButton.addEventListener('click', async () => {
      if (!selectedPage || cacheBusy || layoutLoading || layoutEditor) return;
      if (current?.visitor_layout) { openDialog(); void poll(); return; }
      const epoch = requestEpoch, mediaId = Number(selectedPage.id);
      stop(); closeDialog(); message.textContent = '結果を確認しています…'; startButton.disabled = true;
      try { const data = await request(root.dataset.start, { media_id: mediaId }); if (epoch === requestEpoch) render(data); }
      catch (error) { if (epoch === requestEpoch) showError(error); }
    });
    cacheButtons.forEach(button => button.addEventListener('click', async () => {
      if (!current?.can_manage_cache || current.quality !== 'machine' || !root.dataset.cache
        || cacheBusy || advancing || externalAbort || ['queued', 'running'].includes(current.job?.status)) return;
      const target = button.dataset.cacheTarget, action = button.dataset.cacheAction;
      const name = target === 'transcription' ? '機械翻刻' : '機械現代語訳';
      const consequence = target === 'transcription' ? '\nこの翻刻に基づく機械現代語訳も削除されます。' : '';
      const prompt = action === 'delete'
        ? `この画像の共有${name}を削除しますか？${consequence}\n他の訪問者・サイトにも反映されます。操作履歴は保持します。`
        : `この画像の共有${name}を再生成しますか？${consequence}\n以前の結果は成功時に置き換えます。他の訪問者・サイトにも反映されます。`;
      if (!window.confirm(prompt)) return;
      const epoch = requestEpoch, id = current.id, base_revision = current.revision;
      cacheBusy = true; renderCacheControls(current);
      cacheMessage.textContent = action === 'delete' ? '削除しています…' : '再生成を開始しています…';
      try {
        const data = await request(root.dataset.cache, { id, target, action, base_revision });
        if (epoch !== requestEpoch) return;
        cacheJob = action === 'regenerate' ? { id, target } : null;
        cacheMessage.textContent = action === 'delete' ? `${name}の共有キャッシュを削除しました。` : '再生成を開始しました。処理結果を自動更新します。';
        render(data);
      } catch (error) {
        if (epoch === requestEpoch) cacheMessage.textContent = publicReadingError(error, target === 'translation');
      } finally {
        if (epoch === requestEpoch) { cacheBusy = false; renderCacheControls(current); }
      }
    }));
    tabs.forEach(tab => tab.addEventListener('click', () => activateTab(tab.dataset.tab)));
    get('close').addEventListener('click', closeDialog);
    window.addEventListener('keydown', event => { if (event.key === 'Escape' && dialog.open) closeDialog(); });
    if (translateButton) translateButton.addEventListener('click', async () => {
      if (!current || hasPublishedTranslation(current) || cacheBusy || advancing || externalAbort || ['queued', 'running'].includes(current.job?.status)) return;
      const settings = llmState(policy);
      if (settings.provider === 'local') {
        translateButton.hidden = true; message.textContent = '現代語訳を準備しています…';
        setProgress('現代語訳を開始しています…'); void run('translate'); return;
      }
      if (!settings.hasKey || !settings.model) {
        const details = get('llm-settings').querySelector('details');
        if (details) details.open = true;
        if (!policy.form_enabled) externalStatus.textContent = '設定フォームが無効で、利用できるモデルまたはAPIキーがありません。サイトの管理者にお問い合わせください。';
        else if (settings.locked) externalStatus.textContent = '現代語訳の設定で、保存したAPIキーのロックを解除してください。';
        else if ((!settings.hasKey && !policy.key_input) || (!settings.model && !policy.model_choice)) externalStatus.textContent = '必要なモデルまたはAPIキーがなく、この画面では設定を変更できません。サイトの管理者にお問い合わせください。';
        else externalStatus.textContent = '現代語訳の設定で、' + [
          !settings.model ? 'モデルを指定してください。' : '',
          !settings.hasKey ? '許可された保存方法でAPIキーを登録してください。' : '',
        ].join('');
        return;
      }
      const source = current.transcription || current.lines.map(line => line.text).join('\n');
      if (!confirmCommercial(source, policy)) return;
      const controller = new AbortController(); externalAbort = controller;
      externalStatus.textContent = '商用LLMに本文を送信しています…'; render(current); activateTab('translation');
      try {
        const result = await translateCommercial(source, controller.signal, policy);
        if (externalAbort !== controller || controller.signal.aborted) return;
        privateTranslation = result;
        externalStatus.textContent = 'このページを開いている間だけ表示する、自分用の訳です。図書館の公開データには保存されません。';
      } catch (error) {
        if (externalAbort !== controller) return;
        externalStatus.textContent = publicReadingError(error);
      } finally {
        if (externalAbort === controller) { externalAbort = null; render(current); activateTab('translation'); }
      }
    });
    if (cancelTranslation) cancelTranslation.addEventListener('click', () => { if (externalAbort) externalAbort.abort(); });
    if (clearPrivate) clearPrivate.addEventListener('click', async () => {
      if (cacheBusy || advancing || externalAbort) return;
      if (localTranslationId && root.dataset.forget) {
        const epoch = requestEpoch;
        cacheBusy = true; render(current);
        try { await request(root.dataset.forget, { target: 'translation' }); }
        catch (error) { if (epoch === requestEpoch) externalStatus.textContent = publicReadingError(error); return; }
        finally { if (epoch === requestEpoch) { cacheBusy = false; render(current); } }
        if (epoch !== requestEpoch) return;
        localTranslationId = null; localResultId = null;
        current = { ...current, translation: null, translation_request_id: null, job: null };
      }
      privateTranslation = null; externalStatus.textContent = '自分用の訳を消去しました。'; render(current);
    });
    if (translationEnabled) {
      subscribeLlm(() => { const wasOpen = dialog.open; if (current) render(current); if (!wasOpen) closeDialog(); });
      window.addEventListener('kobun-llm-forget', async () => {
        cancelExternal(); privateTranslation = null; externalStatus.textContent = '';
        if (current && root.dataset.forget) {
          const epoch = ++requestEpoch;
          stop(); advancing = false; cacheBusy = true;
          localTranslationId = null; localResultId = null;
          if (current.translation_scope === 'private') current = { ...current, translation: null, translation_request_id: null, job: null };
          render(current);
          try { await request(root.dataset.forget, { target: 'translation' }); }
          catch (error) { if (epoch === requestEpoch) externalStatus.textContent = publicReadingError(error); }
          finally { if (epoch === requestEpoch) { cacheBusy = false; render(current); } }
          return;
        }
        if (current) render(current);
      });
      window.addEventListener('pagehide', () => { cancelExternal(); privateTranslation = null; translation.textContent = ''; });
    }
    window.addEventListener('pagehide', () => {
      cleanupLayout();
      requestEpoch++; advancing = false; cacheBusy = false;
      if (root.dataset.forget) void fetch(root.dataset.forget, { method: 'POST', credentials: 'same-origin', keepalive: true,
        headers: { 'Content-Type': 'application/json', 'X-Kobun-CSRF': root.dataset.csrf, 'X-Kobun-Reading': root.dataset.reading },
        body: JSON.stringify({ target: 'all' }) }).catch(() => {});
      localTranslationId = null; localResultId = null;
      stop(); current = null; privateTranslation = null; clearTranscription();
    });
    window.addEventListener('pageshow', event => { if (event.persisted) resetResult(); });
    window.addEventListener('beforeunload', () => { if (unsubscribe) unsubscribe(); });
  });
})();
