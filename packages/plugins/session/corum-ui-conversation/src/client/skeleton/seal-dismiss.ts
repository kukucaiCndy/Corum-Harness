/**
 * 角封卡（卡 1 / 卡 2）外部点击与 Esc 收起判定。
 *
 * 命中角封锚点（`[data-seal-anchor]`，含角封币）或卡片内部
 * （`[data-seal-card-root]`，含右侧展开条 `.strip` 与卡内按钮）时不算「外部」，
 * 交由它们自身的点击逻辑处理，避免点展开条收起卡 2 时把整张卡 1 也关掉。
 */
export function isSealOutsideTarget(target: EventTarget | null): boolean {
  if (target === null || typeof (target as { closest?: unknown }).closest !== 'function') return true
  const el = target as Element
  return el.closest('[data-seal-anchor]') === null && el.closest('[data-seal-card-root]') === null
}

/**
 * 注册外部 pointerdown（capture 阶段）与 Escape keydown 监听；返回清理函数。
 */
export function watchSealOutsideDismiss(doc: Document, onDismiss: () => void): () => void {
  const onDocPointerDown = (e: Event): void => {
    if (isSealOutsideTarget(e.target)) onDismiss()
  }
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') onDismiss()
  }
  doc.addEventListener('pointerdown', onDocPointerDown, true)
  doc.addEventListener('keydown', onKeyDown)
  return () => {
    doc.removeEventListener('pointerdown', onDocPointerDown, true)
    doc.removeEventListener('keydown', onKeyDown)
  }
}
