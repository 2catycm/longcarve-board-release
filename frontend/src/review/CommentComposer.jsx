// OpenReview "New Official Comment" 对齐的评论编辑器。
// 字段与规则严格照 ICLR 2027 OpenReview 界面: Title(可选) / Comment(≤5000, Markdown+LaTeX) /
// Write·Preview / Readers(PC、SAC 强制) / Signatures(Authors)。
// 额外提供 Q/W 编号一键插入(回应要 @ 到原始 weakness/question)与"复制评论"便于人工贴到 OpenReview。
// 预览用 board 的 renderMd 渲染 Markdown; LaTeX 原样保留($...$), 由 OpenReview 渲染, 此处不引入重型依赖。

import { useEffect, useRef, useState } from 'react'
import { renderMd } from '../md.js'
import { COMMENT, shortRef } from './reviewPolicy.js'

const ROLES = { author: '作者 · 人类', ai: 'AI 助手', reviewer: '审稿人 · 粘贴' }

export default function CommentComposer({ draft, saving, error, onClose, onSave, onDirty }) {
  const [title, setTitle] = useState(draft.title || '')
  const [text, setText] = useState(draft.text || '')
  const [role, setRole] = useState(draft.role || 'author')
  const [state, setState] = useState(draft.state || 'draft')
  const [readers, setReaders] = useState(() => new Set(draft.readers || COMMENT.defaultReaders))
  const [preview, setPreview] = useState(false)
  const textRef = useRef(null)
  useEffect(() => { textRef.current?.focus() }, [])

  const isReviewer = role === 'reviewer'
  const over = text.length > COMMENT.maxChars
  const empty = !text.trim()
  const covers = draft.covers || []

  const toggleReader = (id) => {
    const def = COMMENT.readers.find((r) => r.id === id)
    if (def?.mandatory) return // 强制项不可取消
    setReaders((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n })
    onDirty?.()
  }
  const insertRef = (key) => {
    const tag = `**${shortRef(key)}:** `
    const el = textRef.current
    if (!el) { setText((t) => t + tag); onDirty?.(); return }
    const start = el.selectionStart ?? text.length
    const end = el.selectionEnd ?? text.length
    const next = text.slice(0, start) + tag + text.slice(end)
    setText(next)
    onDirty?.()
    requestAnimationFrame(() => { el.focus(); const pos = start + tag.length; el.setSelectionRange(pos, pos) })
  }
  const copyComment = async () => {
    try { await navigator.clipboard.writeText(text) } catch { /* 父层有兜底, 这里静默 */ }
  }

  const submit = () => {
    if (empty || over || saving) return
    onSave({
      title: title.trim(),
      text: text.trim(),
      role,
      state: isReviewer ? 'final' : state,
      readers: [...readers],
      signatures: [COMMENT.signature],
    })
  }

  return (
    <div className="rv-dialog rv-composer" role="dialog" aria-modal="true" aria-label="Official Comment 编辑器">
      <div className="rv-dialog-head">
        <h2>{draft.mode === 'edit' ? '编辑 Official Comment' : 'New Official Comment'}</h2>
        <button type="button" className="rv-dialog-close" onClick={onClose} aria-label="关闭">×</button>
      </div>
      <div className="rv-dialog-body">
        <p className="rv-composer-policy">
          ICLR 2027 · 评论 ≤ {COMMENT.maxChars} 字符 · {COMMENT.formatting}
        </p>
        {draft.context && <div className="rv-reply-context">{draft.context}</div>}

        <label className="rv-form-label">Title <span className="rv-opt">(Optional) 一句话概括这条评论</span></label>
        <input className="rv-composer-title" value={title} placeholder="例如：Response to Reviewer 8WWr — Empirical Evaluation (W1, Q1, Q2)"
          onChange={(e) => { setTitle(e.target.value); onDirty?.() }} />

        {covers.length > 0 && (
          <div className="rv-refbar">
            <span className="rv-refbar-label">插入编号引用：</span>
            {covers.map((k) => (
              <button type="button" key={k} className="rv-refchip-btn" title={`插入 ${shortRef(k)} 引用`}
                onClick={() => insertRef(k)}>{shortRef(k)}</button>
            ))}
          </div>
        )}

        <label className="rv-form-label">Comment <span className="rv-req">*</span></label>
        <div className="rv-editor-tabs" role="tablist" aria-label="写作与预览">
          <button type="button" className={preview ? '' : 'active'} onClick={() => setPreview(false)}>Write</button>
          <button type="button" className={preview ? 'active' : ''} onClick={() => setPreview(true)}>Preview</button>
          <span className="rv-tex-note">TeX is supported</span>
          <span className={`rv-charcount ${over ? 'rv-over' : ''}`}>{text.length} / {COMMENT.maxChars}</span>
        </div>
        {preview ? (
          <div className="rv-preview rv-markdown"
            dangerouslySetInnerHTML={{ __html: renderMd(text) || '<p class="rv-muted">写下内容后在这里预览。LaTeX 公式将在 OpenReview 渲染。</p>' }} />
        ) : (
          <textarea ref={textRef} rows="10" value={text}
            placeholder="一条 comment 聚焦一个 question 或 weakness。先复述意见 → 给结论 → 给证据（数字/表格/修订版位置）。用上方编号按钮 @ 到原始 W/Q。"
            onChange={(e) => { setText(e.target.value); onDirty?.() }} />
        )}
        {over && <div className="rv-dialog-error" role="alert">超出 {COMMENT.maxChars} 字符上限，请拆分或精简（OpenReview 会拒绝超长评论）。</div>}

        <div className="rv-form-row rv-composer-meta">
          <label>身份
            <select value={role} disabled={draft.mode === 'edit'} onChange={(e) => { setRole(e.target.value); onDirty?.() }}>
              {Object.entries(ROLES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          <label>写作状态
            <select value={state} disabled={isReviewer} onChange={(e) => { setState(e.target.value); onDirty?.() }}>
              <option value="draft">草稿</option>
              <option value="final">定稿</option>
            </select>
          </label>
        </div>

        <div className="rv-readers">
          <div className="rv-form-label">Readers <span className="rv-req">*</span> <span className="rv-opt">谁可见这条评论（强制项必选）</span></div>
          {COMMENT.readers.map((r) => {
            const checked = r.mandatory || readers.has(r.id)
            return (
              <label key={r.id} className={`rv-reader ${r.mandatory ? 'rv-reader-mandatory' : ''}`}>
                <input type="checkbox" checked={checked} disabled={r.mandatory} onChange={() => toggleReader(r.id)} />
                <span>{r.label} <small>{r.zh}</small>{r.mandatory && <em className="rv-mand-tag">Mandatory</em>}</span>
              </label>
            )
          })}
        </div>
        <div className="rv-signatures">
          <span className="rv-form-label">Signatures <span className="rv-req">*</span></span>
          <span className="rv-sig-chip">ICLR 2027 Conference Submission9612 {COMMENT.signature}</span>
        </div>

        {error && <div className="rv-dialog-error" role="alert">{error}</div>}
        <div className="rv-dialog-footer">
          <button type="button" onClick={onClose}>保留输入并关闭</button>
          {state === 'final' && role === 'author' && (
            <button type="button" onClick={copyComment} disabled={empty || over}>⧉ 复制评论</button>
          )}
          <button type="button" className="rv-primary" disabled={saving || empty || over} onClick={submit}>
            {saving ? '正在保存…' : '保存到卡片'}
          </button>
        </div>
      </div>
    </div>
  )
}
