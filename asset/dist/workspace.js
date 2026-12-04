import { c as wn, j as e, r as l, p as yn, I as _n, d as st, a as rt, l as lt, b as Nn, e as Wt, f as Cn } from "./viewer-CliHQYVE.js";
import { llmState as Xt, subscribeLlm as Sn, providerNames as ot, remainingTimeText as qt, mountLlmSettings as $n, confirmCommercial as Ln, translateCommercial as On } from "./llm.js";
const O = document.getElementById("kobun-workspace"), c = O.dataset.canManage === "1", L = O.dataset.canEditTranscription === "1", Rn = O.dataset.transcriptionScope === "all" ? "all" : "owned", zt = (a) => `${O.dataset.proxy}?endpoint=${encodeURIComponent(a)}`, Tn = JSON.parse(O.dataset.dictionaries || "{}"), Dn = (a) => a === "" ? "なし" : Tn[a] || a;
async function dt(a) {
  if (!a.headers.get("content-type")?.includes("json")) throw new Error("ログイン状態と接続を確認し、ページを再読み込みしてください。");
  const m = await a.json();
  if (!a.ok) throw new Error(m.error || `通信に失敗しました (${a.status})`);
  return m;
}
async function v(a, m = "GET", b) {
  return dt(await fetch(zt(a), {
    method: m,
    credentials: "same-origin",
    cache: "no-store",
    headers: { "Content-Type": "application/json", "X-Kobun-CSRF": O.dataset.csrf },
    body: b === void 0 ? void 0 : JSON.stringify(b)
  }));
}
const ve = [
  { id: "source", title: "資料・ページ", description: "対象資料を選び、その資料の画像ページを選びます。" },
  { id: "layout", title: "レイアウト調整", description: "行の枠と読み順を確認してから、文字を認識します。" },
  { id: "transcription", title: "翻刻確認", description: "画像と照らし合わせ、認識した文字を直します。" },
  { id: "translation", title: "現代語訳（任意）", description: "必要に応じて翻訳する範囲と本文を確認し、訳文を作ります。" },
  { id: "publication", title: "確認・公開", description: "責任表示と権利情報を確認し、公開状態を変更します。" }
], H = (a) => ["queued", "running"].includes(a?.job?.status || ""), En = (a) => a.publication_state === "reviewed" || a.publication_state === "published" || a.transcription_credit || a.review_note || Object.keys(a.transcription_metadata || {}).length > 0 ? "publication" : a.translation || a.translation_draft ? "translation" : a.lines.length && a.lines.every((m) => m.raw !== void 0) ? "transcription" : "layout", In = (a) => a.map((m, b) => ({ ...m, readingOrder: b + 1 })), we = { layout: "レイアウト認識", recognize: "文字認識", translate: "現代語訳", queued: "処理待ち", running: "処理中", human_edit: "レイアウトの手動修正", transcription_edit: "翻刻の修正", image_saved: "画像の保存", translation_input_edit: "翻訳用本文の編集", translation_manual: "現代語訳の入力・修正", translation_commercial: "商用LLMの現代語訳を取り込み", translation_delete: "現代語訳の削除", publication_draft: "下書きへ変更", publication_reviewed: "確認済みへ変更", publication_published: "公開", publication_metadata: "責任表示・研究成果情報の変更", interrupted: "中断", error: "処理失敗" }, Kt = { draft: "下書き", reviewed: "確認済み", published: "公開中" };
function Ht(a) {
  return (!a.status || ["image", "image_saved"].includes(a.status)) && (!a.publication_state || a.publication_state === "draft") && !a.job && a.lines.length === 0 && a.regions.length === 0 && !a.translation && !a.translation_draft && !a.transcription_credit?.trim() && !a.review_note?.trim() && !Object.values(a.transcription_metadata || {}).some((m) => m?.trim()) && Object.keys(a.provenance || {}).length === 0;
}
function Mn(a) {
  return [
    a.started ? `${a.started}ページ着手済み` : "",
    a.imageOnly ? `画像読込のみ ${a.imageOnly}ページ` : ""
  ].filter(Boolean).join("・");
}
function Un(a) {
  if (!a) return { label: "未着手" };
  if (Ht(a)) return { label: "画像読込のみ" };
  const m = a.lines.length > 0 && a.lines.every((j) => j.raw !== void 0);
  let b = a.publication_state === "published" ? "公開中" : a.publication_state === "reviewed" ? "確認済み" : m ? a.transcription_credit?.trim() || a.review_note?.trim() ? "確認・公開" : a.translation || a.translation_draft ? "現代語訳" : "翻刻確認" : "レイアウト調整";
  return H(a) ? (b = a.job?.operation === "translate" ? "現代語訳" : "レイアウト調整", { label: b, detail: `${we[a.job.operation] || "処理"}${a.job.status === "queued" ? "待ち" : "中"}` }) : { label: b, ...a.job?.status === "error" ? { detail: `${we[a.job.operation] || "処理"}に失敗` } : {} };
}
function A(a) {
  return Object.fromEntries(Object.entries(a).flatMap(([m, b]) => {
    const j = typeof b == "string" ? b.trim() : "";
    return j ? [[m, j]] : [];
  }));
}
function ke(a) {
  const m = a.replace(/\r\n?/g, `
`).split(`
`).map((b) => b.replace(/[ \t]+$/u, ""));
  for (; m.length && m.at(-1) === ""; ) m.pop();
  return m;
}
function Pn(a) {
  const m = ke(a), b = [];
  let j = null;
  const F = /^[［\[]\s*[一二三四五六七八九十百〇零0-9０-９]+\s*(?:オ|ウ|表|裏)\s*[］\]]$/u;
  for (const V of m)
    F.test(V.trim()) ? (j?.lines.length && b.push(j), j = { label: V.trim(), lines: [] }) : j && j.lines.push(V);
  return j?.lines.length && b.push(j), b.length ? b : [{ label: "テキスト全体", lines: m }];
}
function ct(a, m, b = "text/plain;charset=utf-8") {
  const j = URL.createObjectURL(new Blob([m], { type: b })), F = document.createElement("a");
  F.href = j, F.download = a, F.click(), setTimeout(() => URL.revokeObjectURL(j), 1e3);
}
function An() {
  const a = l.useRef(null);
  return l.useEffect(() => $n(a.current), []), /* @__PURE__ */ e.jsx("div", { ref: a });
}
function Fn() {
  const a = new URLSearchParams(location.search), [m, b] = l.useState(a.get("identifier") || ""), [j, F] = l.useState(""), [V, Vt] = l.useState(""), [ae, Yt] = l.useState(null), [J, Gt] = l.useState([]), [se, Qt] = l.useState(1), [ye, Zt] = l.useState(0), [ut, Be] = l.useState([]), [i, _e] = l.useState(null), We = l.useRef(null), [d, R] = l.useState("source"), [u, Y] = l.useState([]), [B, ht] = l.useState("auto"), [_, N] = l.useState(null), [E, G] = l.useState(!1), [W, re] = l.useState([]), [Q, le] = l.useState([]), [en, mt] = l.useState(!1), [pt, S] = l.useState(""), [I, tn] = l.useState(null), [Ne, Ce] = l.useState(!1), [oe, Se] = l.useState(null), [bt, nn] = l.useState(!0), [ce, xt] = l.useState(1), [de, gt] = l.useState(1), [T, $e] = l.useState(""), [M, ue] = l.useState(!1), [he, Z] = l.useState(""), [me, ee] = l.useState(!1), [te, ne] = l.useState(!1), [U, w] = l.useState("input"), [X, an] = l.useState(Xt), [y, Le] = l.useState(null), [Oe, jt] = l.useState(!1), Re = l.useRef(null), [Xe, qe] = l.useState(!1), [Te, Ke] = l.useState(null), [pe, ft] = l.useState(""), [q, vt] = l.useState(""), [p, g] = l.useState({}), [sn, kt] = l.useState(!1), [De, wt] = l.useState([]), [Ee, yt] = l.useState([]), [be, ze] = l.useState(""), [He, _t] = l.useState([]), [Nt, Ct] = l.useState([]), [St, $t] = l.useState(""), Ve = l.useRef(null), r = en || H(i), xe = E || M || me, rn = !!i && c && (pe !== (i.review_note || "") || q !== (i.transcription_credit || "") || JSON.stringify(A(p)) !== JSON.stringify(A(i.transcription_metadata || {}))), ie = xe || rn, Ye = u.slice(ce - 1, de).map((t) => t.id), ge = !!u.length && u.every((t) => t.raw !== void 0), x = !E && !M ? i?.translation : null, Ie = ve.findIndex((t) => t.id === d), C = yn(u), Lt = C === "vertical", Me = Cn(C, B), Ue = Lt ? Me === "rtl" ? "ArrowRight" : "ArrowLeft" : "ArrowUp", Ge = Lt ? Me === "rtl" ? "ArrowLeft" : "ArrowRight" : "ArrowDown", Pe = Ue === "ArrowRight" ? "→" : Ue === "ArrowLeft" ? "←" : "↑", Ae = Ge === "ArrowRight" ? "→" : Ge === "ArrowLeft" ? "←" : "↓", Qe = new Map(ut.map((t) => [t.source.media_id, t]));
  i && Qe.set(i.source.media_id, i);
  const Ze = Array.from(Array.from(Qe.values()).reduce((t, n) => {
    const s = n.source.item_id, o = t.get(s) || {
      id: s,
      title: n.source.item_title,
      identifier: n.source.item_identifier || "",
      started: 0,
      imageOnly: 0
    };
    return Ht(n) ? o.imageOnly += 1 : o.started += 1, t.set(s, o), t;
  }, /* @__PURE__ */ new Map()).values()), Fe = J[0]?.item_id ?? i?.source.item_id ?? 0;
  function P(t, n = !1) {
    We.current = t.id, _e(t), Y(t.lines), G(!1), re([]), le([]), Be((h) => h.some((f) => f.id === t.id) ? h.map((f) => f.id === t.id ? t : f) : [...h, t]), ht(t.reading_direction || "auto"), Se(null), Ce(!1), Ke(null), qe(!1), ue(!1), Z(t.translation?.text || ""), ee(!1), ne(!1), Le(null), n || (ft(t.review_note || ""), vt(t.transcription_credit || ""), g(t.transcription_metadata || {}), kt(Object.keys(t.transcription_metadata || {}).length === 0)), $e(t.translation_draft?.text ?? t.translation?.input ?? t.lines.map((h) => h.raw || "").join(""));
    const s = t.translation_draft?.line_ids ?? t.translation?.line_ids, o = t.lines.flatMap((h, f) => !s || s.includes(h.id) ? [f + 1] : []);
    xt(o[0] || 1), gt(o.at(-1) || 1);
  }
  async function k(t) {
    mt(!0), S("");
    try {
      await t();
    } catch (n) {
      S(n.message);
    } finally {
      mt(!1);
    }
  }
  function Ot() {
    return !ie || window.confirm("保存していない変更があります。破棄してページを移動しますか。");
  }
  async function K(t = 1, n, s, o) {
    r || t === 1 && !Ot() || await k(async () => {
      const h = n ? `item_id=${encodeURIComponent(n)}` : `identifier=${encodeURIComponent(t === 1 ? m : j)}`, f = s ? `&media_id=${encodeURIComponent(s)}` : "", $ = await dt(await fetch(`${O.dataset.pages}?${h}&page=${t}${f}`, { cache: "no-store" }));
      if (Gt($.pages), Vt($.title), Qt($.page || t), Zt($.total), Yt($.word_hint_dictionary ?? null), b($.identifier), F($.identifier), t === 1 && (We.current = null, _e(null), Y([]), G(!1), ue(!1), R("source")), s) {
        const Jt = $.pages.find((kn) => kn.media_id === Number(s));
        if (!Jt) throw new Error("指定画像が見つかりません。画像ページ一覧から選び直してください。");
        const Bt = await (o ?? v("documents"));
        Be(Bt), await Rt(Jt, Bt, !0);
      }
    });
  }
  async function Rt(t, n, s = !1) {
    const o = n.find((f) => f.source.media_id === t.media_id);
    if (!c && !o) throw new Error("このページには保存済みの作業がありません。管理者が作業を作成してから修正できます。");
    const h = o ? await v(`documents/${o.id}`) : await v("documents", "POST", { media_id: t.media_id });
    h.source.item_identifier = t.item_identifier, P(h), N(null), R(!c || s && h.lines.length > 0 && h.lines.every((f) => f.raw !== void 0) ? "transcription" : En(h)), w(h.translation ? "result" : "input");
  }
  async function ln(t) {
    r || !Ot() || await k(async () => {
      await Rt(t, ut);
    });
  }
  l.useEffect(() => {
    const t = Sn(() => an(Xt()));
    return () => {
      t(), Re.current?.abort();
    };
  }, []), l.useEffect(() => {
    v("health").then(tn).catch((n) => S(n.message));
    const t = v("documents");
    t.then(Be).catch(() => {
    }), a.get("item_id") ? K(1, a.get("item_id"), a.get("media_id") || void 0, t) : a.get("identifier") && K(1, void 0, a.get("media_id") || void 0, t);
  }, []), l.useEffect(() => {
    if (!i || !H(i)) return;
    const t = i.id;
    let n = !1, s;
    async function o() {
      try {
        const h = await v(`documents/${t}`);
        if (n || We.current !== t) return;
        if (_e(h), S(""), !H(h)) {
          P(h), h.job?.status === "error" ? S(h.job.error || "処理に失敗しました。") : h.job?.operation === "recognize" ? R("transcription") : h.job?.operation === "translate" && (R("translation"), w("result"));
          return;
        }
      } catch (h) {
        n || S(`状態取得を再試行しています。${h.message}`);
      }
      n || (s = setTimeout(o, 1200));
    }
    return s = setTimeout(o, 1e3), () => {
      n = !0, clearTimeout(s);
    };
  }, [i?.id, i?.job?.id]), l.useEffect(() => {
    const t = (n) => {
      (ie || Oe) && (n.preventDefault(), n.returnValue = "");
    };
    return window.addEventListener("beforeunload", t), () => window.removeEventListener("beforeunload", t);
  }, [ie, Oe]), l.useEffect(() => {
    wt([]), yt([]), ze(""), _t([]), Ct([]), $t("");
  }, [i?.id]);
  function z(t) {
    r || d === "layout" && !c || d === "transcription" && !L || (re([...W.slice(-29), u]), le([]), Y(In(t)), G(!0), Ke(null));
  }
  function Tt() {
    !W.length || r || (le([...Q, u]), Y(W[W.length - 1]), re(W.slice(0, -1)), G(!0));
  }
  function Dt() {
    !Q.length || r || (re([...W, u]), Y(Q[Q.length - 1]), le(Q.slice(0, -1)), G(!0));
  }
  function on(t, n) {
    d === "layout" && z(u.map((s) => s.readingOrder === t ? { ...s, ...n, direction: Wt(n), raw: void 0, machineRaw: void 0 } : s));
  }
  function et(t) {
    d === "layout" && (z(u.filter((n) => n.readingOrder !== t)), N(null));
  }
  function tt(t) {
    const n = u.findIndex((o) => o.readingOrder === _);
    if (d !== "layout" || n < 0 || n + t < 0 || n + t >= u.length) return;
    const s = [...u];
    [s[n], s[n + t]] = [s[n + t], s[n]], z(s), N(n + t + 1);
  }
  function cn() {
    if (!i || !oe) return;
    const t = {
      ...oe,
      id: crypto.randomUUID(),
      confidence: 0,
      classId: 1,
      readingOrder: u.length + 1,
      direction: Wt(oe)
    };
    z([...u, t]), N(t.readingOrder), Ce(!1), Se(null);
  }
  function dn(t) {
    if (!c || d !== "layout" || t === B || u.some((s) => s.raw !== void 0) && !window.confirm("読み方向を変えると文字認識結果を解除します。保存済みの版は履歴に残ります。続けますか。")) return;
    const n = Nn(u, C, t).map((s) => ({ ...s, raw: void 0, machineRaw: void 0 }));
    ht(t), z(n), N(null);
  }
  l.useEffect(() => {
    const t = (n) => {
      if (!(r || !["layout", "transcription"].includes(d) || n.target.closest("input,textarea,select,[contenteditable]"))) {
        if ((n.ctrlKey || n.metaKey) && n.key.toLowerCase() === "z") {
          n.preventDefault(), n.shiftKey ? Dt() : Tt();
          return;
        }
        d !== "layout" || _ === null || ((n.key === Ue || n.key === Ge) && (n.preventDefault(), n.stopImmediatePropagation(), tt(n.key === Ue ? -1 : 1)), (n.key === "Delete" || n.key === "Backspace") && (n.preventDefault(), et(_)), n.key === "Escape" && N(null));
      }
    };
    return window.addEventListener("keydown", t, !0), () => window.removeEventListener("keydown", t, !0);
  });
  async function je() {
    if (!i) throw new Error("ページを選択してください。");
    if (!E) return i;
    const t = d === "transcription" ? await v(`documents/${i.id}/transcription`, "PUT", {
      base_revision: i.revision,
      lines: u.map((n) => ({ id: n.id, raw: n.raw ?? "" }))
    }) : await v(`documents/${i.id}/layout`, "PUT", {
      base_revision: i.revision,
      lines: u,
      reading_direction: B
    });
    return P(t, !0), t;
  }
  async function fe(t = !1) {
    const n = d === "translation" && me, s = he;
    if (n && y && (y.input !== T || JSON.stringify(y.line_ids) !== JSON.stringify(Ye)))
      throw new Error("生成後に翻訳用本文または行の範囲が変わっています。本文を元に戻すか、入力をキャンセルしてから作り直してください。");
    let o = await je();
    return d === "translation" && (M || t && !o.translation_draft) && (o = await v(`documents/${o.id}/translation-input`, "PUT", {
      base_revision: o.revision,
      text: T,
      line_ids: Ye
    }), P(o, !0)), n && (o = await v(`documents/${o.id}/translation`, "PUT", {
      base_revision: o.revision,
      text: s,
      input: o.translation_draft?.text ?? T,
      line_ids: o.translation_draft?.line_ids ?? Ye,
      ...y ? {
        method: "commercial",
        provider: y.provider,
        model: y.model,
        prompt_revision: y.prompt_revision,
        human_edited: s !== y.text
      } : {}
    }), P(o, !0)), c && (pe !== (o.review_note || "") || q !== (o.transcription_credit || "") || JSON.stringify(A(p)) !== JSON.stringify(A(o.transcription_metadata || {}))) && (o = await v(`documents/${o.id}/review`, "PUT", {
      base_revision: o.revision,
      state: o.publication_state || "draft",
      note: pe,
      credit: q,
      metadata: A(p)
    }), P(o)), o;
  }
  async function Et(t) {
    if (!r) {
      if (d === "translation" && t !== "translation" && (M || me)) {
        if (!window.confirm("保存していない翻訳用本文または現代語訳の編集を破棄して移動しますか。")) return;
        $e(i?.translation_draft?.text ?? i?.translation?.input ?? u.map((n) => n.raw || "").join("")), ue(!1), Z(i?.translation?.text || ""), ee(!1), ne(!1);
      }
      E ? await k(async () => {
        await je(), R(t), t === "translation" && w("input");
      }) : (R(t), t === "translation" && w("input")), Ce(!1), Se(null);
    }
  }
  async function nt(t) {
    if (!i || r || !c) return;
    if (t === "translate" && X.provider !== "local") {
      if (!Ln(T)) return;
      await k(async () => {
        const s = await fe(!0), o = new AbortController();
        Re.current = o, jt(!0), w("result");
        try {
          const h = await On(s.translation_draft.text, o.signal);
          Le({ ...h, line_ids: s.translation_draft.line_ids }), Z(h.text), ee(!0), ne(!0);
        } finally {
          Re.current = null, jt(!1);
        }
      });
      return;
    }
    const n = t === "layout" && u.length > 0;
    n && !window.confirm("レイアウトと翻刻を再認識結果に置き換えます。保存済みの版は履歴に残ります。続けますか。") || t === "recognize" && u.some((s) => s.raw) && !window.confirm("文字を再認識します。保存済みの翻刻は履歴に残ります。続けますか。") || await k(async () => {
      const s = t === "translate" ? await fe(!0) : await je();
      _e(await v(`documents/${s.id}/jobs`, "POST", {
        operation: t,
        base_revision: s.revision,
        force: n,
        line_ids: t === "translate" ? s.translation_draft?.line_ids : void 0
      })), t === "translate" && w("result");
    });
  }
  function it(t, n) {
    if (!c || M && !window.confirm("翻訳用本文の編集を破棄し、選択した行から作り直しますか。")) return;
    const s = Math.min(t, n), o = Math.max(t, n);
    xt(s), gt(o), $e(u.slice(s - 1, o).map((h) => h.raw || "").join("")), ue(!0), w("input");
  }
  function It(t, n = De) {
    const s = Array.from(new Set(t)).filter((o) => !!n[o]).sort((o, h) => o - h);
    yt(s), ze(s.flatMap((o) => n[o].lines).join(`
`));
  }
  function un(t, n) {
    It(n ? [...Ee, t] : Ee.filter((s) => s !== t));
  }
  async function hn(t) {
    if (t.size <= 0 || t.size > 1e7) {
      S("取込ファイルは10 MB以内にしてください。");
      return;
    }
    await k(async () => {
      let n, s = [], o = [];
      if (t.name.toLowerCase().endsWith(".docx")) {
        const h = new FormData();
        h.append("file", t);
        const f = await dt(await fetch(O.dataset.importUrl, {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          headers: { "X-Kobun-CSRF": O.dataset.csrf },
          body: h
        }));
        n = f.sections, s = f.legend || [], o = f.notation || [], f.metadata && Object.keys(f.metadata).length && g(($) => ({ ...f.metadata, ...A($) }));
      } else if (t.name.toLowerCase().endsWith(".txt") || t.type.startsWith("text/"))
        n = Pn(await t.text());
      else
        throw new Error("Word（.docx）またはテキスト（.txt）ファイルを選択してください。");
      if (!n.length) throw new Error("取込可能な翻刻本文が見つかりません。");
      wt(n), _t(s), Ct(o), $t(`${t.name} · ${n.length}ページ候補`), It([0], n);
    });
  }
  async function mn() {
    if (!i || r || !L) return;
    const t = ke(be);
    if (t.length !== u.length) {
      S(`取込テキストは${t.length}行、画像のレイアウトは${u.length}行です。改行を調整して行数を一致させてください。`);
      return;
    }
    if (!t.some((n) => n.trim())) {
      S("翻刻を1文字以上入力してください。");
      return;
    }
    u.some((n) => n.raw?.trim()) && !window.confirm("現在の翻刻を取込テキストで置き換えます。保存済みの版は履歴に残ります。続けますか。") || (d === "layout" ? await k(async () => {
      const n = await je();
      re([]), le([]), Y(n.lines.map((s, o) => ({ ...s, raw: t[o] }))), G(!0), R("transcription"), N(null);
    }) : z(u.map((n, s) => ({ ...n, raw: t[s] }))));
  }
  async function pn() {
    !i?.translation || r || !c || window.confirm("この現代語訳を削除します。翻訳用本文と過去の履歴は残ります。よろしいですか。") && await k(async () => {
      const t = await v(`documents/${i.id}/translation`, "DELETE", { base_revision: i.revision });
      P(t, !0), w("input");
    });
  }
  function at() {
    !c || r || (Le(null), Z(i?.translation?.text || ""), ee(!1), ne(!0), w("result"));
  }
  function bn() {
    Le(null), Z(i?.translation?.text || ""), ee(!1), ne(!1), i?.translation || w("input");
  }
  async function xn() {
    if (!(!i || !c || r || !he.trim())) {
      if (!me && i.translation) {
        ne(!1);
        return;
      }
      await k(async () => {
        await fe(!0), w("result");
      });
    }
  }
  async function gn() {
    i && await k(async () => {
      const t = await v(`documents/${i.id}/history`);
      ct(`${i.id}-record.json`, JSON.stringify({ document: i, history: t }, null, 2), "application/json");
    });
  }
  async function jn() {
    if (Xe) {
      qe(!1);
      return;
    }
    qe(!0), i && Te === null && await k(async () => Ke(await v(`documents/${i.id}/history`)));
  }
  async function Mt() {
    !i || r || await k(async () => {
      await fe(), R("publication");
    });
  }
  async function Je(t) {
    !i || !c || r || xe || await k(async () => P(await v(`documents/${i.id}/review`, "PUT", {
      base_revision: i.revision,
      state: t,
      note: pe,
      credit: q,
      metadata: A(p)
    })));
  }
  const Ut = u.find((t) => t.readingOrder === _), Pt = !J.length || m !== j, D = i?.publication_state || "draft", At = Object.keys(A(p)).length, fn = d === "source" ? c ? Pt ? "資料を開く" : "一覧からページを選んでください" : J.length ? "左から画像ページを選んでください" : "上から対象資料を選んでください" : d === "layout" ? c ? u.length ? "調整を確定して文字認識" : "レイアウトを認識" : "レイアウトは閲覧のみ" : d === "transcription" ? E ? c ? "翻刻の修正を保存して次へ" : "翻刻の修正を保存" : c ? "翻刻を確定して訳文の準備へ" : "翻刻は保存されています" : d === "translation" ? U === "result" ? te ? y ? "生成した現代語訳を保存" : "入力した現代語訳を保存" : x ? "確認・公開へ" : "現代語訳を入力" : c ? X.provider === "local" ? "この本文を現代語訳" : `${ot[X.provider]}でこの本文を現代語訳` : "現代語訳は実験機能です" : D === "draft" ? "確認済みにする" : D === "reviewed" ? "公開する" : "公開中", Ft = r || (d === "source" ? !m.trim() || !Pt : !i || (d === "layout" ? !c || !I?.ocr_ready : d === "transcription" ? !L || !ge || !u.some((t) => t.raw?.trim()) || !c && !E : d === "translation" ? U === "result" ? te ? !c || !he.trim() : !x : !c || !T.trim() || (X.provider === "local" ? !I?.llm_ready : !X.hasKey || !X.model) : !c || !ge || !q.trim() || D === "published" || xe));
  function vn() {
    d === "source" ? K() : d === "layout" ? nt(u.length ? "recognize" : "layout") : d === "transcription" ? k(async () => {
      await je(), c && (R("translation"), w("input"));
    }) : d === "translation" ? U === "result" && te ? xn() : U === "result" && x ? Mt() : nt("translate") : D === "draft" ? Je("reviewed") : D === "reviewed" && Je("published");
  }
  return /* @__PURE__ */ e.jsxs("section", { className: "kobun-app", "aria-label": "古典籍の実験ワークスペース", children: [
    /* @__PURE__ */ e.jsxs("div", { className: "kobun-heading", children: [
      /* @__PURE__ */ e.jsxs("div", { className: "kobun-material-picker", children: [
        /* @__PURE__ */ e.jsx("label", { htmlFor: "kobun-material", children: "対象資料" }),
        /* @__PURE__ */ e.jsxs("select", { id: "kobun-material", value: Fe || "", disabled: r || !Ze.length, onChange: (t) => t.target.value && void K(1, t.target.value), children: [
          /* @__PURE__ */ e.jsx("option", { value: "", children: "保存済み資料から選択" }),
          !!Fe && !Ze.some((t) => t.id === Fe) && /* @__PURE__ */ e.jsxs("option", { value: Fe, children: [
            V || i?.source.item_title,
            " — ",
            j || i?.source.item_identifier || "識別子なし",
            "（未着手）"
          ] }),
          Ze.map((t) => /* @__PURE__ */ e.jsxs("option", { value: t.id, children: [
            t.title,
            " — ",
            t.identifier || "識別子なし",
            "（",
            Mn(t),
            "）"
          ] }, t.id))
        ] })
      ] }),
      /* @__PURE__ */ e.jsxs("div", { className: "kobun-utilities", children: [
        /* @__PURE__ */ e.jsx("span", { className: "kobun-muted", children: c ? "管理者 · 全工程を操作可能" : L ? `翻刻修正者 · ${Rn === "all" ? "閲覧可能な全資料" : "自分が所有する資料"}のみ` : "閲覧のみ" }),
        /* @__PURE__ */ e.jsx("span", { className: "kobun-muted", children: I ? `OCR ${I.ocr_ready ? "準備済み" : "未準備"} · 現代語訳 ${I.llm_ready ? "準備済み" : "未準備"}${I.llm_model ? ` · ${I.llm_model}` : ""}` : "接続を確認中" }),
        i && /* @__PURE__ */ e.jsx("span", { className: `kobun-publication is-${i.publication_state || "draft"}`, children: Kt[i.publication_state || "draft"] })
      ] })
    ] }),
    /* @__PURE__ */ e.jsx("ol", { className: "kobun-steps", "aria-label": "作業の手順", children: ve.map((t, n) => /* @__PURE__ */ e.jsx("li", { children: /* @__PURE__ */ e.jsxs("button", { "aria-current": d === t.id ? "step" : void 0, disabled: r || n === 1 && !i || n > 1 && !ge, onClick: () => Et(t.id), children: [
      /* @__PURE__ */ e.jsx("span", { children: n + 1 }),
      t.title
    ] }) }, t.id)) }),
    /* @__PURE__ */ e.jsx("div", { className: "kobun-record-toggle", children: /* @__PURE__ */ e.jsx(
      "button",
      {
        className: "kobun-link kobun-disclosure",
        "aria-expanded": Xe,
        "aria-controls": "kobun-work-history",
        disabled: !i || r,
        onClick: () => {
          jn();
        },
        children: "作業履歴"
      }
    ) }),
    pt && /* @__PURE__ */ e.jsxs("div", { role: "alert", className: "kobun-error", children: [
      pt,
      /* @__PURE__ */ e.jsx("button", { onClick: () => S(""), "aria-label": "メッセージを閉じる", children: "×" })
    ] }),
    Xe && i && /* @__PURE__ */ e.jsxs("div", { className: "kobun-record", id: "kobun-work-history", children: [
      /* @__PURE__ */ e.jsx("h3", { children: "作業履歴" }),
      /* @__PURE__ */ e.jsx("div", { className: "kobun-tools", children: /* @__PURE__ */ e.jsx("button", { disabled: r || ie, onClick: gn, children: "記録を保存 (.json)" }) }),
      Te === null ? /* @__PURE__ */ e.jsx("p", { className: "kobun-muted", children: "履歴を読み込んでいます…" }) : Te.length ? /* @__PURE__ */ e.jsx("ol", { id: "kobun-history-list", children: Te.map((t) => /* @__PURE__ */ e.jsxs("li", { children: [
        "版 ",
        t.document.revision,
        " · ",
        we[t.event] || t.event,
        " · ",
        new Date(t.recorded_at * 1e3).toLocaleString("ja-JP"),
        t.actor ? ` · ${t.actor.name} (${t.actor.role})` : ""
      ] }, t.document.revision)) }) : /* @__PURE__ */ e.jsx("p", { className: "kobun-muted", children: "過去の版はありません。" }),
      /* @__PURE__ */ e.jsxs("details", { children: [
        /* @__PURE__ */ e.jsx("summary", { children: "画像・処理条件" }),
        /* @__PURE__ */ e.jsx("pre", { children: JSON.stringify({ source: i.source, image_sha256: i.image_sha256, metrics: i.last_metrics }, null, 2) })
      ] })
    ] }),
    /* @__PURE__ */ e.jsxs("div", { className: "kobun-stage-description", children: [
      /* @__PURE__ */ e.jsx("b", { children: ve[Ie].title }),
      /* @__PURE__ */ e.jsx("span", { children: ve[Ie].description })
    ] }),
    d === "source" && (c ? /* @__PURE__ */ e.jsxs("form", { className: "kobun-source", onSubmit: (t) => {
      t.preventDefault(), Ft || K();
    }, children: [
      /* @__PURE__ */ e.jsx("label", { htmlFor: "kobun-identifier", children: "別の資料を指定" }),
      /* @__PURE__ */ e.jsx("input", { id: "kobun-identifier", value: m, disabled: r, placeholder: "dcterms:identifier または公開URL", onChange: (t) => b(t.target.value) }),
      /* @__PURE__ */ e.jsx("p", { className: "kobun-muted", children: "保存済み資料は上の「対象資料」から選べます。新しく取り込む資料は識別子、または Clean Url の公開URLで開きます。" })
    ] }) : /* @__PURE__ */ e.jsxs("div", { className: "kobun-source", children: [
      /* @__PURE__ */ e.jsx("p", { children: "上の「対象資料」から作業する資料を選んでください。" }),
      /* @__PURE__ */ e.jsx("p", { className: "kobun-muted", children: "権限範囲内で、保存済みの作業がある資料だけを表示しています。" })
    ] })),
    /* @__PURE__ */ e.jsxs("div", { className: "kobun-layout", children: [
      /* @__PURE__ */ e.jsxs("aside", { className: "kobun-pages", "aria-label": "画像ページ一覧", children: [
        /* @__PURE__ */ e.jsxs("div", { className: "kobun-page-context", children: [
          /* @__PURE__ */ e.jsx("span", { children: "選択中の資料" }),
          /* @__PURE__ */ e.jsx("strong", { children: V || "未選択" }),
          j && /* @__PURE__ */ e.jsx("small", { children: j })
        ] }),
        /* @__PURE__ */ e.jsxs("h3", { children: [
          "画像ページ ",
          ye ? `(${ye})` : ""
        ] }),
        !J.length && /* @__PURE__ */ e.jsx("p", { className: "kobun-muted", children: "対象資料を選ぶと、その資料の画像だけがここに並びます。" }),
        J.map((t) => {
          const n = Qe.get(t.media_id), s = Un(n);
          return /* @__PURE__ */ e.jsxs(
            "button",
            {
              className: i?.source.media_id === t.media_id ? "is-selected" : "",
              disabled: r || !c && !n,
              title: !c && !n ? "管理者がまだ作業を作成していない画像です" : void 0,
              onClick: () => ln(t),
              children: [
                /* @__PURE__ */ e.jsx("b", { children: t.position }),
                /* @__PURE__ */ e.jsx("span", { children: /* @__PURE__ */ e.jsx("strong", { children: t.title }) }),
                /* @__PURE__ */ e.jsx("small", { children: s.label }),
                s.detail && /* @__PURE__ */ e.jsx("small", { role: "status", children: s.detail })
              ]
            },
            t.media_id
          );
        }),
        ye > 100 && /* @__PURE__ */ e.jsxs("div", { className: "kobun-tools", children: [
          /* @__PURE__ */ e.jsx("button", { disabled: se <= 1 || r, onClick: () => K(se - 1), children: "前" }),
          /* @__PURE__ */ e.jsx("span", { children: se }),
          /* @__PURE__ */ e.jsx("button", { disabled: se * 100 >= ye || r, onClick: () => K(se + 1), children: "次" })
        ] })
      ] }),
      /* @__PURE__ */ e.jsxs("div", { className: "kobun-editor", children: [
        /* @__PURE__ */ e.jsxs("div", { className: "kobun-tools kobun-image-tools", children: [
          /* @__PURE__ */ e.jsxs("label", { children: [
            /* @__PURE__ */ e.jsx("input", { type: "checkbox", checked: bt, onChange: (t) => nn(t.target.checked) }),
            "行の枠を表示"
          ] }),
          d === "layout" && /* @__PURE__ */ e.jsxs("label", { className: "kobun-reading-direction", children: [
            "読み方向",
            /* @__PURE__ */ e.jsxs(
              "select",
              {
                "aria-label": "読み方向",
                value: B,
                disabled: !i || r || !c,
                onChange: (t) => dn(t.target.value),
                children: [
                  /* @__PURE__ */ e.jsx("option", { value: "auto", children: "自動（縦: 右→左／横: 左→右）" }),
                  /* @__PURE__ */ e.jsx("option", { value: "ltr", children: "左から右" }),
                  /* @__PURE__ */ e.jsx("option", { value: "rtl", children: "右から左" })
                ]
              }
            )
          ] }),
          d === "layout" && c && /* @__PURE__ */ e.jsxs(e.Fragment, { children: [
            /* @__PURE__ */ e.jsx("button", { disabled: !i || r, "aria-pressed": Ne, onClick: () => {
              Ce(!Ne), N(null);
            }, children: "枠を描く" }),
            Ne && /* @__PURE__ */ e.jsx("button", { disabled: !oe || r, onClick: cn, children: "描いた範囲を追加" })
          ] })
        ] }),
        /* @__PURE__ */ e.jsx("div", { className: "kobun-viewer viewer-wrap", children: i ? /* @__PURE__ */ e.jsx(
          _n,
          {
            ref: Ve,
            dataUrl: zt(`documents/${i.id}/image`),
            lines: u,
            regions: i.regions,
            showOverlays: bt,
            selectedOrder: r ? null : _,
            editable: d === "layout" && c && !r,
            onSelectLine: r ? () => {
            } : N,
            onUpdateLine: on,
            onDeleteLine: et,
            regionMode: !r && d === "layout" && Ne,
            selectedRegion: oe,
            onRegionDraw: Se
          }
        ) : /* @__PURE__ */ e.jsxs("div", { className: "kobun-empty", children: [
          /* @__PURE__ */ e.jsx("b", { children: J.length ? "画像ページを選択してください" : "資料の画像を見ながら作業します" }),
          /* @__PURE__ */ e.jsx("p", { children: J.length ? "左の一覧から、作業する画像を開きます。" : c ? "資料の識別子を入力するか、上の対象資料から選んでください。" : "上の対象資料から選んでください。" })
        ] }) }),
        (d === "layout" && c || d === "transcription" && L) && /* @__PURE__ */ e.jsxs("div", { className: "kobun-tools kobun-image-tools", children: [
          /* @__PURE__ */ e.jsx("button", { disabled: !W.length || r, onClick: Tt, children: "元に戻す" }),
          /* @__PURE__ */ e.jsx("button", { disabled: !Q.length || r, onClick: Dt, children: "やり直す" }),
          d === "layout" && /* @__PURE__ */ e.jsxs(e.Fragment, { children: [
            /* @__PURE__ */ e.jsx("span", { className: "kobun-order-label", children: "読み順" }),
            /* @__PURE__ */ e.jsx(
              "button",
              {
                className: "kobun-order-arrow",
                "aria-label": `選択行を後ろへ（${Ae}キー）`,
                title: `読み順を後ろへ（${Ae}キー）`,
                disabled: _ === null || r,
                onClick: () => tt(1),
                children: Ae
              }
            ),
            /* @__PURE__ */ e.jsx(
              "button",
              {
                className: "kobun-order-arrow",
                "aria-label": `選択行を前へ（${Pe}キー）`,
                title: `読み順を前へ（${Pe}キー）`,
                disabled: _ === null || r,
                onClick: () => tt(-1),
                children: Pe
              }
            ),
            /* @__PURE__ */ e.jsx("button", { disabled: _ === null || r, onClick: () => _ !== null && et(_), children: "行を削除" })
          ] })
        ] }),
        /* @__PURE__ */ e.jsx("p", { className: "kobun-caption", children: i ? `${i.width} × ${i.height} px · ${u.length}行${u.length ? ` · ${st(C)} · 読み方向 ${rt(B, C)}` : ""} · 版 ${i.revision}` : "ホイールで拡大・縮小、ドラッグで画像を移動できます。" })
      ] }),
      /* @__PURE__ */ e.jsxs("div", { className: "kobun-results", children: [
        d === "source" && /* @__PURE__ */ e.jsxs("div", { className: "kobun-guide", children: [
          /* @__PURE__ */ e.jsx("h3", { children: "一つのページを、順に確認" }),
          /* @__PURE__ */ e.jsx("p", { children: "画像の行を整え、翻刻を確かめ、その本文から現代語訳を作ります。" }),
          /* @__PURE__ */ e.jsx("p", { children: "次の操作は、画面下の緑色のボタンに表示されます。" }),
          /* @__PURE__ */ e.jsx("p", { className: "kobun-muted", children: "保存済みのページは、前回の作業から再開できます。" })
        ] }),
        (d === "layout" || d === "transcription") && !!u.length && L && /* @__PURE__ */ e.jsxs("div", { className: "kobun-transcription-actions", children: [
          /* @__PURE__ */ e.jsxs("details", { className: "kobun-import", children: [
            /* @__PURE__ */ e.jsx("summary", { children: "翻刻済みテキストを取り込む" }),
            /* @__PURE__ */ e.jsx("p", { className: "kobun-muted", children: "Wordの丁付ごとの本文、または1行を画像の1行に対応させたテキストを取り込めます。複数の丁付は文書内の順につないで反映します。" }),
            /* @__PURE__ */ e.jsxs("label", { className: "kobun-import-file", children: [
              "Word／テキストファイル",
              /* @__PURE__ */ e.jsx(
                "input",
                {
                  type: "file",
                  accept: ".docx,.txt,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                  disabled: r,
                  onChange: (t) => {
                    const n = t.currentTarget.files?.[0];
                    t.currentTarget.value = "", n && hn(n);
                  }
                }
              )
            ] }),
            St && /* @__PURE__ */ e.jsx("p", { className: "kobun-muted", children: St }),
            !!De.length && /* @__PURE__ */ e.jsxs("fieldset", { className: "kobun-import-sections", children: [
              /* @__PURE__ */ e.jsx("legend", { children: "取り込むページ（複数選択できます）" }),
              De.map((t, n) => /* @__PURE__ */ e.jsxs("label", { children: [
                /* @__PURE__ */ e.jsx(
                  "input",
                  {
                    type: "checkbox",
                    checked: Ee.includes(n),
                    disabled: r,
                    onChange: (s) => un(n, s.target.checked)
                  }
                ),
                /* @__PURE__ */ e.jsx("span", { children: t.label }),
                /* @__PURE__ */ e.jsxs("small", { children: [
                  t.lines.length,
                  "行"
                ] })
              ] }, `${t.label}-${n}`))
            ] }),
            !!Nt.length && /* @__PURE__ */ e.jsxs("p", { className: "kobun-muted", children: [
              "解析: ",
              Nt.join("／")
            ] }),
            !!He.length && /* @__PURE__ */ e.jsxs("details", { children: [
              /* @__PURE__ */ e.jsxs("summary", { children: [
                "検出した凡例（",
                He.length,
                "項目）"
              ] }),
              /* @__PURE__ */ e.jsx("ul", { children: He.map((t, n) => /* @__PURE__ */ e.jsx("li", { children: t }, n)) })
            ] }),
            /* @__PURE__ */ e.jsx("label", { htmlFor: "kobun-import-text", children: "取込内容（1行＝画像の1行）" }),
            /* @__PURE__ */ e.jsx(
              "textarea",
              {
                id: "kobun-import-text",
                value: be,
                disabled: r,
                placeholder: "ここへ翻刻済みテキストを貼り付けることもできます。",
                onChange: (t) => ze(t.target.value)
              }
            ),
            /* @__PURE__ */ e.jsxs("p", { className: ke(be).length === u.length ? "kobun-import-count is-matched" : "kobun-import-count", children: [
              !!De.length && /* @__PURE__ */ e.jsxs(e.Fragment, { children: [
                "選択 ",
                Ee.length,
                "ページ · "
              ] }),
              "取込 ",
              ke(be).length,
              "行 ／ レイアウト ",
              u.length,
              "行"
            ] }),
            /* @__PURE__ */ e.jsx(
              "button",
              {
                className: "kobun-primary",
                disabled: r || ke(be).length !== u.length,
                onClick: () => {
                  mn();
                },
                children: "選択したページを取り込む"
              }
            )
          ] }),
          d === "transcription" && /* @__PURE__ */ e.jsx("button", { className: "kobun-link", disabled: !ge, onClick: () => ct(`${i.id}-transcription.txt`, u.map((t) => t.raw || "").join(`
`)), children: "翻刻をダウンロード" })
        ] }),
        d === "layout" && /* @__PURE__ */ e.jsxs(e.Fragment, { children: [
          /* @__PURE__ */ e.jsx("h3", { children: "行の枠と読み順" }),
          /* @__PURE__ */ e.jsxs("p", { className: "kobun-muted", children: [
            "行を選ぶと画像上の枠を調整できます。番号の順に文字を読み取ります。",
            u.length && c ? `${Pe}・${Ae}キー、または画像下の矢印で順番を入れ替えられます。` : ""
          ] }),
          !u.length && /* @__PURE__ */ e.jsx("p", { children: "下の「レイアウトを認識」から始めます。" }),
          /* @__PURE__ */ e.jsxs("p", { className: "kobun-direction", "aria-live": "polite", children: [
            st(C),
            " · ",
            rt(B, C)
          ] }),
          /* @__PURE__ */ e.jsx("ol", { className: `kobun-order is-${C} reading-${Me}`, children: u.map((t) => /* @__PURE__ */ e.jsx("li", { "data-line-id": t.id, className: `is-${lt(t)}`, children: /* @__PURE__ */ e.jsxs("button", { className: _ === t.readingOrder ? "is-selected" : "", onClick: () => {
            N(t.readingOrder), Ve.current?.scrollToLine(t.readingOrder);
          }, children: [
            /* @__PURE__ */ e.jsx("b", { children: t.readingOrder }),
            /* @__PURE__ */ e.jsx("span", { children: t.raw || `${Math.round(t.width)} × ${Math.round(t.height)} px` })
          ] }) }, t.id)) }),
          Ut && /* @__PURE__ */ e.jsxs("p", { className: "kobun-muted", children: [
            "行 ",
            Ut.readingOrder,
            " を選択中"
          ] }),
          !!u.length && c && /* @__PURE__ */ e.jsxs("details", { children: [
            /* @__PURE__ */ e.jsx("summary", { children: "レイアウトをやり直す" }),
            /* @__PURE__ */ e.jsx("p", { className: "kobun-muted", children: "現在の枠と翻刻を置き換えます。保存済みの版は履歴に残ります。" }),
            /* @__PURE__ */ e.jsx("button", { disabled: r || !I?.ocr_ready, onClick: () => nt("layout"), children: "レイアウトを再認識" })
          ] })
        ] }),
        d === "transcription" && /* @__PURE__ */ e.jsxs(e.Fragment, { children: [
          /* @__PURE__ */ e.jsx("h3", { children: "画像と翻刻を照合" }),
          /* @__PURE__ */ e.jsxs("p", { className: "kobun-muted", children: [
            "番号を押すと該当する行へ移動します。",
            L ? "保存済みの翻刻も修正できます。" : "このアカウントは閲覧のみです。"
          ] }),
          L && i?.translation && /* @__PURE__ */ e.jsx("p", { className: "kobun-notice", children: "翻刻を修正すると、現在の翻訳用本文と現代語訳は履歴に残したうえで解除されます。" }),
          !!u.length && /* @__PURE__ */ e.jsxs("p", { className: "kobun-direction", "aria-live": "polite", children: [
            st(C),
            " · ",
            rt(B, C)
          ] }),
          /* @__PURE__ */ e.jsx("ol", { className: `kobun-lines is-${C} reading-${Me}`, children: u.map((t) => /* @__PURE__ */ e.jsxs("li", { className: `${_ === t.readingOrder ? "is-selected " : ""}is-${lt(t)}`, children: [
            /* @__PURE__ */ e.jsx("button", { onClick: () => {
              N(t.readingOrder), Ve.current?.scrollToLine(t.readingOrder);
            }, children: t.readingOrder }),
            /* @__PURE__ */ e.jsx("textarea", { className: `is-${lt(t)}`, "aria-label": `行 ${t.readingOrder} の翻刻`, value: t.raw ?? "", disabled: r || !L, onChange: (n) => z(u.map((s) => s.id === t.id ? { ...s, raw: n.target.value } : s)) })
          ] }, t.id)) })
        ] }),
        d === "translation" && /* @__PURE__ */ e.jsxs(e.Fragment, { children: [
          c && /* @__PURE__ */ e.jsx(An, {}),
          /* @__PURE__ */ e.jsxs("div", { className: "kobun-tabs", role: "tablist", "aria-label": "翻訳の表示", children: [
            /* @__PURE__ */ e.jsx("button", { id: "kobun-input-tab", role: "tab", "aria-selected": U === "input", "aria-controls": "kobun-input-panel", onClick: () => w("input"), children: "翻訳する本文" }),
            /* @__PURE__ */ e.jsx(
              "button",
              {
                id: "kobun-result-tab",
                role: "tab",
                "aria-selected": U === "result",
                "aria-controls": "kobun-result-panel",
                disabled: !c && !x && !H(i),
                onClick: () => {
                  w("result"), !x && c && !te && at();
                },
                children: "現代語訳"
              }
            )
          ] }),
          U === "input" ? /* @__PURE__ */ e.jsxs("div", { id: "kobun-input-panel", role: "tabpanel", "aria-labelledby": "kobun-input-tab", children: [
            /* @__PURE__ */ e.jsx("h3", { children: "翻訳する範囲" }),
            /* @__PURE__ */ e.jsxs("div", { className: "kobun-range", children: [
              /* @__PURE__ */ e.jsxs("label", { children: [
                "開始行",
                /* @__PURE__ */ e.jsx("select", { "aria-label": "翻訳の開始行", value: ce, disabled: r || !c, onChange: (t) => it(Number(t.target.value), de), children: u.map((t) => /* @__PURE__ */ e.jsx("option", { value: t.readingOrder, children: t.readingOrder }, t.id)) })
              ] }),
              /* @__PURE__ */ e.jsx("span", { children: "〜" }),
              /* @__PURE__ */ e.jsxs("label", { children: [
                "終了行",
                /* @__PURE__ */ e.jsx("select", { "aria-label": "翻訳の終了行", value: de, disabled: r || !c, onChange: (t) => it(ce, Number(t.target.value)), children: u.map((t) => /* @__PURE__ */ e.jsx("option", { value: t.readingOrder, children: t.readingOrder }, t.id)) })
              ] })
            ] }),
            /* @__PURE__ */ e.jsx("p", { className: "kobun-muted", children: "文や段落が途中で切れない範囲を選びます。画像上の改行はつなげています。見出しや注記は必要に応じて除いてください。" }),
            /* @__PURE__ */ e.jsx("label", { htmlFor: "kobun-translation-input", children: "翻訳用本文" }),
            /* @__PURE__ */ e.jsx("textarea", { id: "kobun-translation-input", value: T, disabled: r || !c, onChange: (t) => {
              $e(t.target.value), ue(!0);
            } }),
            /* @__PURE__ */ e.jsxs("p", { className: "kobun-muted", children: [
              T.length,
              "文字 · ここでの編集は翻刻には反映されません。現代語訳は実験的な補助機能です。"
            ] }),
            ae && X.provider === "local" && /* @__PURE__ */ e.jsxs("p", { className: "kobun-muted kobun-word-hints", children: [
              "語の手掛かりの辞書: ",
              ae.label,
              ae.value ? "（資料の設定）" : "",
              ae.edit_url && /* @__PURE__ */ e.jsxs(e.Fragment, { children: [
                " · ",
                /* @__PURE__ */ e.jsx("a", { href: `${ae.edit_url}#kobun-ocr-word-hints`, target: "_blank", rel: "noopener", children: "資料の編集画面で変更" })
              ] })
            ] }),
            /* @__PURE__ */ e.jsxs("div", { className: "kobun-result-actions", children: [
              /* @__PURE__ */ e.jsx("button", { className: "kobun-link", disabled: r || !c, onClick: () => it(ce, de), children: "選択した翻刻から作り直す" }),
              c && /* @__PURE__ */ e.jsx("button", { className: "kobun-link", disabled: r, onClick: at, children: x ? "保存済みの現代語訳を修正" : "現代語訳を手入力" })
            ] })
          ] }) : /* @__PURE__ */ e.jsx("div", { id: "kobun-result-panel", role: "tabpanel", "aria-labelledby": "kobun-result-tab", children: Oe ? /* @__PURE__ */ e.jsxs("div", { role: "status", children: [
            /* @__PURE__ */ e.jsx("p", { children: "商用LLMで訳文を生成しています…" }),
            /* @__PURE__ */ e.jsx("button", { onClick: () => Re.current?.abort(), children: "生成を中止" })
          ] }) : H(i) ? /* @__PURE__ */ e.jsx("p", { role: "status", children: "訳文を生成しています…" }) : te ? /* @__PURE__ */ e.jsxs("div", { className: "kobun-manual-translation", children: [
            y && /* @__PURE__ */ e.jsxs("p", { className: "kobun-notice", children: [
              "商用LLMによる機械生成・未確認の訳です。確認して保存してください。使用モデル: ",
              y.model,
              " · ",
              ot[y.provider]
            ] }),
            /* @__PURE__ */ e.jsx("label", { htmlFor: "kobun-manual-translation", children: "現代語訳" }),
            /* @__PURE__ */ e.jsx(
              "textarea",
              {
                id: "kobun-manual-translation",
                value: he,
                disabled: r || !c,
                maxLength: 32e3,
                placeholder: "管理者が確認した現代語訳を入力してください。",
                onChange: (t) => {
                  Z(t.target.value), ee(!0);
                }
              }
            ),
            /* @__PURE__ */ e.jsxs("p", { className: "kobun-muted", children: [
              he.length,
              "文字 · ",
              y ? "商用LLMの訳として、モデル・取込者・版履歴を記録します。" : "管理者による入力として、入力者と版履歴を記録します。"
            ] }),
            /* @__PURE__ */ e.jsx("div", { className: "kobun-result-actions", children: /* @__PURE__ */ e.jsx("button", { disabled: r, onClick: bn, children: "入力をキャンセル" }) })
          ] }) : x ? /* @__PURE__ */ e.jsxs(e.Fragment, { children: [
            /* @__PURE__ */ e.jsx("p", { className: "kobun-notice", children: x.method === "manual" ? "管理者が入力した訳文です。" : "機械が生成した訳です。原文と照合して確認してください。" }),
            x.review_warnings?.map((t) => /* @__PURE__ */ e.jsx("p", { className: "kobun-notice", children: t }, t)),
            /* @__PURE__ */ e.jsx("div", { className: "kobun-translation", children: x.text }),
            /* @__PURE__ */ e.jsxs("p", { className: "kobun-muted", children: [
              x.method === "manual" ? "管理者による入力" : x.model,
              x.provider ? ` · ${ot[x.provider]}` : "",
              x.human_edited ? " · 管理者による修正あり" : "",
              x.method !== "manual" && x.method !== "commercial" && typeof i?.provenance?.translate?.word_hint_dictionary == "string" ? ` · 語の手掛かり: ${Dn(i.provenance.translate.word_hint_dictionary)}` : "",
              " · 行 ",
              ce,
              "〜",
              de
            ] }),
            !!x.uncertainties?.length && /* @__PURE__ */ e.jsxs("div", { className: "kobun-uncertainties", children: [
              /* @__PURE__ */ e.jsx("h3", { children: "原文と照合する箇所" }),
              /* @__PURE__ */ e.jsx("p", { className: "kobun-muted", children: "読みの候補は機械による推定です。翻刻・翻訳用本文には自動反映しません。" }),
              /* @__PURE__ */ e.jsx("ul", { children: x.uncertainties.map((t, n) => /* @__PURE__ */ e.jsxs("li", { children: [
                /* @__PURE__ */ e.jsx("q", { children: t.source }),
                /* @__PURE__ */ e.jsx("p", { children: t.reason }),
                t.reading && /* @__PURE__ */ e.jsxs("p", { children: [
                  "読みの候補：",
                  t.reading
                ] })
              ] }, n)) })
            ] }),
            /* @__PURE__ */ e.jsxs("details", { children: [
              /* @__PURE__ */ e.jsx("summary", { children: "この訳に使った本文" }),
              /* @__PURE__ */ e.jsx("p", { className: "kobun-prewrap", children: x.input })
            ] }),
            /* @__PURE__ */ e.jsxs("div", { className: "kobun-result-actions", children: [
              /* @__PURE__ */ e.jsx("button", { className: "kobun-link", disabled: r, onClick: () => ct(`${i.id}-translation.txt`, x.text), children: "訳文をダウンロード" }),
              c && /* @__PURE__ */ e.jsx("button", { className: "kobun-link", disabled: r, onClick: at, children: "この現代語訳を修正" }),
              c && /* @__PURE__ */ e.jsx("button", { className: "kobun-danger", disabled: r, onClick: () => {
                pn();
              }, children: "この現代語訳を削除" })
            ] })
          ] }) : /* @__PURE__ */ e.jsx("p", { children: "翻訳する本文を確認してください。" }) })
        ] }),
        d === "publication" && i && /* @__PURE__ */ e.jsxs("section", { className: "kobun-publication-panel", children: [
          /* @__PURE__ */ e.jsxs("div", { className: "kobun-publication-summary", children: [
            /* @__PURE__ */ e.jsx("h3", { children: "公開状態" }),
            /* @__PURE__ */ e.jsx("p", { children: /* @__PURE__ */ e.jsx("span", { className: `kobun-publication is-${D}`, children: Kt[D] }) }),
            /* @__PURE__ */ e.jsxs("dl", { children: [
              /* @__PURE__ */ e.jsx("dt", { children: "翻刻" }),
              /* @__PURE__ */ e.jsx("dd", { children: ge ? `${u.length}行` : "未完成" }),
              /* @__PURE__ */ e.jsx("dt", { children: "現代語訳" }),
              /* @__PURE__ */ e.jsx("dd", { children: i.translation ? "あり" : "なし（翻刻だけでも公開できます）" })
            ] }),
            /* @__PURE__ */ e.jsx("p", { className: "kobun-muted", children: "公開中のデータだけが資料ページで機械生成結果より優先して表示されます。翻刻や訳文を変更すると下書きへ戻ります。" })
          ] }),
          /* @__PURE__ */ e.jsxs("label", { className: "kobun-required-field", children: [
            /* @__PURE__ */ e.jsxs("span", { className: "kobun-field-label", children: [
              "翻刻責任者 ",
              /* @__PURE__ */ e.jsx("b", { children: "必須" })
            ] }),
            /* @__PURE__ */ e.jsx(
              "input",
              {
                type: "text",
                value: q,
                disabled: !c || r,
                maxLength: 500,
                placeholder: "氏名、担当グループ名など",
                onChange: (t) => vt(t.target.value)
              }
            )
          ] }),
          /* @__PURE__ */ e.jsx("p", { className: "kobun-muted", children: "公開中の翻刻とともに、責任表示として公開ページへ表示します。" }),
          !q.trim() && c && /* @__PURE__ */ e.jsx("p", { className: "kobun-notice", children: "確認済みにするには、翻刻責任者を入力してください。" }),
          /* @__PURE__ */ e.jsxs(
            "details",
            {
              className: "kobun-attribution-disclosure",
              open: sn,
              onToggle: (t) => kt(t.currentTarget.open),
              children: [
                /* @__PURE__ */ e.jsxs("summary", { children: [
                  "研究成果・権利情報（",
                  At ? `${At}項目入力済み` : "未入力",
                  "）"
                ] }),
                /* @__PURE__ */ e.jsxs("fieldset", { className: "kobun-attribution-editor", disabled: !c || r, children: [
                  /* @__PURE__ */ e.jsx("p", { className: "kobun-muted", children: "作成者を研究成果として識別・引用できる情報と、利用条件を記録します。Word取込で検出した値は候補として自動入力されます。" }),
                  /* @__PURE__ */ e.jsxs("label", { className: "is-wide", children: [
                    "成果名",
                    /* @__PURE__ */ e.jsx(
                      "input",
                      {
                        value: p.title || "",
                        maxLength: 500,
                        onChange: (t) => g((n) => ({ ...n, title: t.target.value }))
                      }
                    )
                  ] }),
                  /* @__PURE__ */ e.jsxs("label", { className: "is-wide", children: [
                    "作成者（1名につき1行）",
                    /* @__PURE__ */ e.jsx(
                      "textarea",
                      {
                        value: p.contributors || "",
                        maxLength: 2e3,
                        onChange: (t) => g((n) => ({ ...n, contributors: t.target.value }))
                      }
                    )
                  ] }),
                  /* @__PURE__ */ e.jsxs("label", { className: "is-wide", children: [
                    "作成者識別子（ORCID・researchmap等、対応する順に1名につき1行）",
                    /* @__PURE__ */ e.jsx(
                      "textarea",
                      {
                        value: p.contributor_identifiers || "",
                        maxLength: 2e3,
                        onChange: (t) => g((n) => ({ ...n, contributor_identifiers: t.target.value }))
                      }
                    )
                  ] }),
                  /* @__PURE__ */ e.jsxs("label", { children: [
                    "所属",
                    /* @__PURE__ */ e.jsx(
                      "input",
                      {
                        value: p.affiliation || "",
                        maxLength: 1e3,
                        onChange: (t) => g((n) => ({ ...n, affiliation: t.target.value }))
                      }
                    )
                  ] }),
                  /* @__PURE__ */ e.jsxs("label", { children: [
                    "役割・分担",
                    /* @__PURE__ */ e.jsx(
                      "input",
                      {
                        value: p.contribution_note || "",
                        maxLength: 2e3,
                        placeholder: "翻刻、校訂、資料調査など",
                        onChange: (t) => g((n) => ({ ...n, contribution_note: t.target.value }))
                      }
                    )
                  ] }),
                  /* @__PURE__ */ e.jsxs("label", { children: [
                    "掲載誌",
                    /* @__PURE__ */ e.jsx(
                      "input",
                      {
                        value: p.journal_title || "",
                        maxLength: 500,
                        onChange: (t) => g((n) => ({ ...n, journal_title: t.target.value }))
                      }
                    )
                  ] }),
                  /* @__PURE__ */ e.jsxs("label", { children: [
                    "巻号",
                    /* @__PURE__ */ e.jsx(
                      "input",
                      {
                        value: p.journal_issue || "",
                        maxLength: 200,
                        placeholder: "第30号",
                        onChange: (t) => g((n) => ({ ...n, journal_issue: t.target.value }))
                      }
                    )
                  ] }),
                  /* @__PURE__ */ e.jsxs("label", { children: [
                    "雑誌識別子",
                    /* @__PURE__ */ e.jsx(
                      "input",
                      {
                        value: p.journal_identifiers || "",
                        maxLength: 500,
                        placeholder: "ISSN 0000-0000／NCID AAXXXXXXXX",
                        onChange: (t) => g((n) => ({ ...n, journal_identifiers: t.target.value }))
                      }
                    )
                  ] }),
                  /* @__PURE__ */ e.jsxs("label", { children: [
                    "刊行年",
                    /* @__PURE__ */ e.jsx(
                      "input",
                      {
                        value: p.publication_year || "",
                        maxLength: 20,
                        inputMode: "numeric",
                        onChange: (t) => g((n) => ({ ...n, publication_year: t.target.value }))
                      }
                    )
                  ] }),
                  /* @__PURE__ */ e.jsxs("label", { children: [
                    "発行日",
                    /* @__PURE__ */ e.jsx(
                      "input",
                      {
                        type: "date",
                        value: p.publication_date || "",
                        maxLength: 30,
                        onChange: (t) => g((n) => ({ ...n, publication_date: t.target.value }))
                      }
                    )
                  ] }),
                  /* @__PURE__ */ e.jsxs("label", { children: [
                    "掲載ページ",
                    /* @__PURE__ */ e.jsx(
                      "input",
                      {
                        value: p.publication_pages || "",
                        maxLength: 100,
                        placeholder: "1–26",
                        onChange: (t) => g((n) => ({ ...n, publication_pages: t.target.value }))
                      }
                    )
                  ] }),
                  /* @__PURE__ */ e.jsxs("label", { className: "is-wide", children: [
                    "発行主体",
                    /* @__PURE__ */ e.jsx(
                      "input",
                      {
                        value: p.publisher || "",
                        maxLength: 500,
                        onChange: (t) => g((n) => ({ ...n, publisher: t.target.value }))
                      }
                    )
                  ] }),
                  /* @__PURE__ */ e.jsxs("label", { children: [
                    "DOI／恒久識別子",
                    /* @__PURE__ */ e.jsx(
                      "input",
                      {
                        value: p.doi || "",
                        maxLength: 300,
                        onChange: (t) => g((n) => ({ ...n, doi: t.target.value }))
                      }
                    )
                  ] }),
                  /* @__PURE__ */ e.jsxs("label", { children: [
                    "掲載先URL",
                    /* @__PURE__ */ e.jsx(
                      "input",
                      {
                        type: "url",
                        value: p.publication_url || "",
                        maxLength: 2e3,
                        placeholder: "https://…",
                        onChange: (t) => g((n) => ({ ...n, publication_url: t.target.value }))
                      }
                    )
                  ] }),
                  /* @__PURE__ */ e.jsxs("label", { children: [
                    "権利状態",
                    /* @__PURE__ */ e.jsxs(
                      "select",
                      {
                        value: p.rights_status || "",
                        onChange: (t) => g((n) => ({ ...n, rights_status: t.target.value })),
                        children: [
                          /* @__PURE__ */ e.jsx("option", { value: "", children: "未設定" }),
                          /* @__PURE__ */ e.jsx("option", { value: "copyrighted", children: "著作権あり" }),
                          /* @__PURE__ */ e.jsx("option", { value: "not_asserted", children: "翻刻本文について著作権を主張しない" }),
                          /* @__PURE__ */ e.jsx("option", { value: "undetermined", children: "権利状態を確認中" }),
                          /* @__PURE__ */ e.jsx("option", { value: "other", children: "その他・個別条件" })
                        ]
                      }
                    )
                  ] }),
                  /* @__PURE__ */ e.jsxs("label", { children: [
                    "権利者",
                    /* @__PURE__ */ e.jsx(
                      "input",
                      {
                        value: p.rights_holder || "",
                        maxLength: 500,
                        onChange: (t) => g((n) => ({ ...n, rights_holder: t.target.value }))
                      }
                    )
                  ] }),
                  /* @__PURE__ */ e.jsxs("label", { className: "is-wide", children: [
                    "権利に関する説明",
                    /* @__PURE__ */ e.jsx(
                      "textarea",
                      {
                        value: p.rights_statement || "",
                        maxLength: 2e3,
                        placeholder: "翻刻本文、校訂、注釈など、権利表示の対象を明記してください。",
                        onChange: (t) => g((n) => ({ ...n, rights_statement: t.target.value }))
                      }
                    )
                  ] }),
                  /* @__PURE__ */ e.jsxs("label", { children: [
                    "利用条件・ライセンス",
                    /* @__PURE__ */ e.jsx(
                      "input",
                      {
                        value: p.license_label || "",
                        maxLength: 300,
                        placeholder: "CC BY 4.0 など",
                        onChange: (t) => g((n) => ({ ...n, license_label: t.target.value }))
                      }
                    )
                  ] }),
                  /* @__PURE__ */ e.jsxs("label", { children: [
                    "ライセンスURL",
                    /* @__PURE__ */ e.jsx(
                      "input",
                      {
                        type: "url",
                        value: p.license_url || "",
                        maxLength: 2e3,
                        placeholder: "https://…",
                        onChange: (t) => g((n) => ({ ...n, license_url: t.target.value }))
                      }
                    )
                  ] }),
                  /* @__PURE__ */ e.jsxs("label", { className: "is-wide", children: [
                    "推奨引用表記",
                    /* @__PURE__ */ e.jsx(
                      "textarea",
                      {
                        value: p.citation || "",
                        maxLength: 3e3,
                        onChange: (t) => g((n) => ({ ...n, citation: t.target.value }))
                      }
                    )
                  ] })
                ] })
              ]
            }
          ),
          /* @__PURE__ */ e.jsxs("label", { className: "kobun-review-note", children: [
            "確認メモ",
            /* @__PURE__ */ e.jsx(
              "textarea",
              {
                value: pe,
                disabled: !c || r,
                maxLength: 2e3,
                placeholder: "画像との照合範囲、未確認箇所、判断事項など",
                onChange: (t) => ft(t.target.value)
              }
            )
          ] }),
          !c && /* @__PURE__ */ e.jsx("p", { className: "kobun-muted", children: "このアカウントでは公開状態を変更できません。" })
        ] })
      ] })
    ] }),
    /* @__PURE__ */ e.jsxs("div", { className: "kobun-actionbar", children: [
      /* @__PURE__ */ e.jsx("div", { className: "kobun-action-status", role: "status", children: Oe ? /* @__PURE__ */ e.jsxs(e.Fragment, { children: [
        /* @__PURE__ */ e.jsx("span", { className: "kobun-spinner" }),
        "商用LLMで現代語訳を生成中"
      ] }) : H(i) ? /* @__PURE__ */ e.jsxs(e.Fragment, { children: [
        /* @__PURE__ */ e.jsx("span", { className: "kobun-spinner" }),
        we[i.job.operation],
        " · ",
        i.job.status === "queued" ? `処理待ち（前に${i.job.jobs_ahead || 0}件）` : `${we[i.job.status]}${qt(i.job.progress) ? `（${qt(i.job.progress)}）` : ""}`
      ] }) : ie ? "未保存の変更があります" : i ? "変更は保存されています" : "資料を開いて開始" }),
      /* @__PURE__ */ e.jsxs("div", { className: "kobun-tools", children: [
        Ie > 0 && /* @__PURE__ */ e.jsx("button", { disabled: r, onClick: () => Et(ve[Ie - 1].id), children: "戻る" }),
        i && /* @__PURE__ */ e.jsx("button", { disabled: r || !ie || E && d === "transcription" && !L || E && d !== "transcription" && !c || M && !c || M && !T.trim(), onClick: () => k(async () => {
          await fe();
        }), children: d === "publication" ? "入力内容を保存" : "途中保存" }),
        d === "translation" && c && !te && !(U === "result" && x) && /* @__PURE__ */ e.jsx(
          "button",
          {
            disabled: r || me || M && !T.trim(),
            onClick: () => {
              Mt();
            },
            children: x ? "確認・公開へ" : "現代語訳を作らず確認・公開へ"
          }
        ),
        d === "publication" && D === "reviewed" && /* @__PURE__ */ e.jsx("button", { disabled: r || xe, onClick: () => {
          Je("draft");
        }, children: "下書きへ戻す" }),
        d === "publication" && D === "published" && /* @__PURE__ */ e.jsx("button", { disabled: r || xe, onClick: () => {
          Je("reviewed");
        }, children: "公開を取り下げる" }),
        /* @__PURE__ */ e.jsx("button", { className: "kobun-primary", disabled: Ft, onClick: vn, children: fn })
      ] })
    ] }),
    /* @__PURE__ */ e.jsxs("div", { className: "kobun-credit", children: [
      "レイアウト編集UI: ",
      /* @__PURE__ */ e.jsx("a", { href: "https://github.com/yuta1984/honkoku-ocr-web", target: "_blank", rel: "noreferrer", children: "みんなで翻刻OCR" }),
      "（Yuta Hashimoto, 2025）を改変 · ",
      /* @__PURE__ */ e.jsx("a", { href: "https://creativecommons.org/licenses/by/4.0/", target: "_blank", rel: "noreferrer", children: "CC BY 4.0" }),
      " · OCR: NDL古典籍OCR-Lite"
    ] })
  ] });
}
wn.createRoot(O).render(/* @__PURE__ */ e.jsx(Fn, {}));
