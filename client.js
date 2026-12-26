window.__ModuleLoader__.load({
  id: '@local/session-move',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useLayoutEffect, useRef, useSyncExternalStore } = React

    const NS = 'sessionMove'
    const ICON_KEY = 'sessionMove.move'
    const CHANNEL = '/session-move'
    const ENDPOINT = 'move'

    const en = {
      'menu.move': 'Move to workspace…',
      'workspace.default': 'Default workspace',
      'dialog.title': 'Move session to another workspace?',
      'dialog.description': 'Move “{title}” from “{from}” to “{to}”? Conversation history, attachments, and the session’s place in DSH are kept.',
      'dialog.running': 'This session is still running. The current response will be stopped, and the session will be available again in the new workspace after the move.',
      'dialog.cancel': 'Cancel',
      'dialog.confirm': 'Move session',
      'dialog.pending': 'Moving session…',
      'dialog.error': 'Could not move the session: {message}',
      'dialog.untitled': 'Untitled session',
      'dialog.ungrouped': 'Ungrouped',
      'toast.moved': 'Session moved to “{workspace}”',
      'toast.movedWithWarnings': 'Session moved, but some related data could not be finished. Check the Host log for details.',
    }

    const zh = {
      'menu.move': '移动到工作区…',
      'workspace.default': '默认工作区',
      'dialog.title': '将会话移动到其他工作区？',
      'dialog.description': '将从“{from}”把会话“{title}”移动到“{to}”？对话历史、附件和会话在 DSH 中的位置都会保留。',
      'dialog.running': '此会话仍在运行。当前回复将被停止，移动后会话会在新工作区中重新可用。',
      'dialog.cancel': '取消',
      'dialog.confirm': '移动会话',
      'dialog.pending': '正在移动会话…',
      'dialog.error': '无法移动会话：{message}',
      'dialog.untitled': '未命名会话',
      'dialog.ungrouped': '未分组',
      'toast.moved': '会话已移动到“{workspace}”',
      'toast.movedWithWarnings': '会话已移动，但部分相关数据处理未完成。详情请查看 Host 日志。',
    }

    const ru = {
      'menu.move': 'Переместить в…',
      'workspace.default': 'Рабочее пространство по умолчанию',
      'dialog.title': 'Переместить сессию в другое рабочее пространство?',
      'dialog.description': 'Переместить сессию «{title}» из «{from}» в «{to}»? История переписки, вложения и место сессии в DSH сохранятся.',
      'dialog.running': 'Сессия ещё выполняется. Текущий ответ будет остановлен; после переноса сессия снова станет доступна в новом рабочем пространстве.',
      'dialog.cancel': 'Отмена',
      'dialog.confirm': 'Переместить сессию',
      'dialog.pending': 'Перемещение сессии…',
      'dialog.error': 'Не удалось переместить сессию: {message}',
      'dialog.untitled': 'Сессия без названия',
      'dialog.ungrouped': 'Без рабочего пространства',
      'toast.moved': 'Сессия перемещена в «{workspace}»',
      'toast.movedWithWarnings': 'Сессия перемещена, но некоторые связанные данные не удалось обработать. Подробности — в журнале Host.',
    }

    const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex="0"]'

    const CSS = `
.dsh-session-move-root {
  position: fixed;
  inset: 0;
  z-index: 1000;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  pointer-events: auto;
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 14px;
}
.dsh-session-move-mask {
  position: absolute;
  inset: 0;
  background: color-mix(in srgb, var(--dsw-alias-state-idle-primary) 52%, transparent);
  backdrop-filter: blur(4px);
  animation: dsh-session-move-fade 120ms ease-out;
}
.dsh-session-move-dialog {
  position: relative;
  z-index: 1;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 20px;
  width: min(440px, 100%);
  max-height: 100%;
  padding: 0 0 24px;
  overflow: auto;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 16px;
  background: var(--dsw-alias-bg-overlay);
  box-shadow: 0 20px 60px color-mix(in srgb, var(--dsw-alias-label-primary) 18%, transparent);
  animation: dsh-session-move-rise 140ms ease-out;
  outline: none;
}
.dsh-session-move-dialog:focus { outline: none; }
.dsh-session-move-content { display: flex; flex-direction: column; width: 100%; }
.dsh-session-move-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  padding: 22px 24px 12px;
}
.dsh-session-move-title {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 0;
  color: var(--dsw-alias-label-primary);
  font-size: 16px;
  line-height: 24px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.dsh-session-move-title-icon {
  flex: none;
  display: inline-flex;
  margin-top: 3px;
  color: var(--dsw-alias-brand-primary);
}
.dsh-session-move-close {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
.dsh-session-move-close:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent);
}
.dsh-session-move-close:disabled { cursor: not-allowed; opacity: 0.4; }
.dsh-session-move-description {
  margin: 0;
  padding: 0 24px;
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  line-height: 22px;
  font-weight: 400;
  overflow-wrap: anywhere;
}
.dsh-session-move-warning {
  margin: 12px 24px 0;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, transparent);
  border-radius: 8px;
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 18px;
  overflow-wrap: anywhere;
}
.dsh-session-move-status {
  padding: 12px 24px 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
}
.dsh-session-move-error {
  margin: 12px 24px 0;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, transparent);
  border-radius: 8px;
  color: var(--dsw-alias-state-error-primary);
  font-size: 12px;
  line-height: 18px;
  overflow-wrap: anywhere;
}
.dsh-session-move-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 0 24px;
}
.dsh-session-move-button {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 36px;
  padding: 0 14px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 14px;
  line-height: 22px;
  font-weight: 500;
  cursor: pointer;
}
.dsh-session-move-button:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent);
}
.dsh-session-move-button:disabled { cursor: not-allowed; opacity: 0.4; }
.dsh-session-move-button-primary:not(:disabled) {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, var(--dsw-alias-border-l1));
  color: var(--dsw-alias-brand-primary);
}
.dsh-session-move-button-primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 9%, transparent);
}
.dsh-session-move-button:focus-visible,
.dsh-session-move-close:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 2px;
}
@keyframes dsh-session-move-fade { from { opacity: 0; } to { opacity: 1; } }
@keyframes dsh-session-move-rise { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }
@media (prefers-reduced-motion: reduce) {
  .dsh-session-move-mask, .dsh-session-move-dialog { animation: none; }
}
`

    function MoveIcon({ size = 16, className }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 20 20', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
        className, 'aria-hidden': true, focusable: 'false', style: { display: 'block' },
      },
        h('path', { d: 'M2.9 6.1A1.6 1.6 0 0 1 4.5 4.5h3.2l1.55 1.9h6.25a1.6 1.6 0 0 1 1.6 1.6v6.1a1.6 1.6 0 0 1-1.6 1.6h-11a1.6 1.6 0 0 1-1.6-1.6V6.1Z' }),
        h('path', { d: 'M7.2 11.1h6.1' }),
        h('path', { d: 'm11.1 8.9 2.2 2.2-2.2 2.2' })
      )
    }

    function CloseIcon({ size = 14 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 14 14', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round',
        'aria-hidden': true, focusable: 'false', style: { display: 'block' },
      },
        h('path', { d: 'M3 3l8 8' }),
        h('path', { d: 'M11 3l-8 8' })
      )
    }

    function errorText(error) {
      return error instanceof Error ? error.message : String(error)
    }

    function apply(ctx) {
      let disposed = false
      let activeCall = null
      let state = { request: null, busy: false, error: null }
      const listeners = new Set()

      const getState = () => state
      const subscribe = (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      }
      const emit = (patch) => {
        state = { ...state, ...patch }
        for (const listener of [...listeners]) listener()
      }
      const tNow = () => ctx.locale.bind(NS)
      const getLocaleSnapshot = () => ctx.locale.getSnapshot()
      const subscribeLocale = (listener) => ctx.locale.subscribe(listener)

      ctx.effect(() => ctx.locale.register(NS, { en, zh, ru }), 'session-move: dictionaries')

      ctx.effect(() => () => {
        disposed = true
        activeCall?.abort()
        activeCall = null
        listeners.clear()
        state = { request: null, busy: false, error: null }
      }, 'session-move: dialog state')

      function dismiss() {
        if (state.busy || state.request === null) return
        emit({ request: null, error: null })
      }

      function workspaceTitle(item, t) {
        const title = typeof item.title === 'string' ? item.title : ''
        return title === 'default-workspace' ? t('workspace.default') : (title || item.path)
      }

      function requestMove(target, workspace, row, owner) {
        if (disposed || state.busy || state.request !== null) return
        const t = tNow()
        const fromName = owner === undefined ? t('dialog.ungrouped') : workspaceTitle(owner, t)
        const toName = workspaceTitle(workspace, t)
        const titleFromRow = typeof row.title === 'string' ? row.title : ''
        const displayTitle = titleFromRow.trim() !== '' ? titleFromRow : (typeof target.displayTitle === 'string' ? target.displayTitle : '')
        emit({
          request: {
            sessionId: target.sessionId,
            displayTitle,
            fromName,
            toName,
            targetWorkspaceId: workspace.workspaceId,
            running: row.running === true,
          },
          busy: false,
          error: null,
        })
      }

      async function confirm() {
        if (disposed || state.request === null || state.busy) return
        const request = state.request
        const call = new AbortController()
        activeCall = call
        emit({ busy: true, error: null })

        let response
        try {
          response = await ctx.connection.rpc.call(CHANNEL, ENDPOINT, {
            sessionId: request.sessionId,
            targetWorkspaceId: request.targetWorkspaceId,
          }, call.signal)
        } catch (error) {
          if (disposed) return
          activeCall = null
          emit({ busy: false, error: tNow()('dialog.error', { message: errorText(error) }) })
          return
        }
        activeCall = null
        if (disposed) return

        if (response === null || typeof response !== 'object' || response.ok !== true) {
          const message = response?.error?.message || 'Unknown transport error'
          emit({ busy: false, error: tNow()('dialog.error', { message }) })
          return
        }

        const result = response.value !== null && typeof response.value === 'object' ? response.value : {}
        const warnings = Array.isArray(result.warnings) ? result.warnings : []
        emit({ request: null, busy: false, error: null })

        if (warnings.length > 0) {
          for (const warning of warnings) console.warn('session-move:', warning)
          ctx.contextMenus.notify(tNow()('toast.movedWithWarnings'), false)
        } else {
          ctx.contextMenus.notify(tNow()('toast.moved', { workspace: request.toName }), true)
        }

        // The Host emits session added/removed frames during the move. A list
        // refresh covers a missed frame and also pulls the cold titles whose
        // checkpoint identities were re-keyed by the Host.
        void ctx.sessions.refresh().catch((error) => { console.warn('session-move: session list refresh failed:', error) })
      }

      function MoveSessionDialog() {
        const snapshot = useSyncExternalStore(subscribe, getState, getState)
        useSyncExternalStore(subscribeLocale, getLocaleSnapshot, getLocaleSnapshot)
        const request = snapshot.request
        const busy = snapshot.busy
        const error = snapshot.error
        const dialogRef = useRef(null)
        const cancelRef = useRef(null)
        const restoreRef = useRef(null)
        const busyRef = useRef(busy)
        busyRef.current = busy

        useLayoutEffect(() => {
          const dialog = dialogRef.current
          if (request === null || dialog === null) return
          const ownerDocument = dialog.ownerDocument
          const view = ownerDocument.defaultView ?? window
          const previous = ownerDocument.activeElement
          restoreRef.current = previous instanceof HTMLElement ? previous : null
          if (!dialog.contains(ownerDocument.activeElement)) {
            ;(cancelRef.current ?? dialog).focus({ preventScroll: true })
          }

          const onKeyDown = (event) => {
            if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return
            if (event.key === 'Escape' && !event.shiftKey) {
              event.preventDefault()
              event.stopPropagation()
              if (!event.repeat && !busyRef.current) dismiss()
              return
            }
            if (event.key !== 'Tab') return
            const items = [...dialog.querySelectorAll(FOCUSABLE)]
              .filter(item => !item.closest('[inert], [hidden]'))
            if (items.length === 0) {
              event.preventDefault()
              dialog.focus({ preventScroll: true })
              return
            }
            const first = items[0] ?? dialog
            const last = items.at(-1) ?? dialog
            const active = ownerDocument.activeElement
            if (active === dialog || !dialog.contains(active)
              || (event.shiftKey && active === first) || (!event.shiftKey && active === last)) {
              event.preventDefault()
              ;(event.shiftKey ? last : first).focus()
            }
          }

          view.addEventListener('keydown', onKeyDown, true)
          return () => {
            view.removeEventListener('keydown', onKeyDown, true)
            const target = restoreRef.current
            const active = ownerDocument.activeElement
            if (target?.isConnected && !target.closest('[inert], [hidden]')
              && (active === ownerDocument.body || active === null || dialog.contains(active))) {
              target.focus({ preventScroll: true })
            }
          }
        }, [request])

        if (request === null) return null
        const t = tNow()
        const title = request.displayTitle.trim() === '' ? t('dialog.untitled') : request.displayTitle

        return h(React.Fragment, null,
          h('style', { key: 'style' }, CSS),
          h('div', { className: 'dsh-session-move-root', role: 'presentation' },
            h('div', {
              className: 'dsh-session-move-mask',
              'aria-hidden': true,
              onClick: () => { if (!busy) dismiss() },
            }),
            h('div', {
              ref: dialogRef,
              className: 'dsh-session-move-dialog',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-labelledby': 'session-move-title',
              'aria-describedby': 'session-move-description',
              tabIndex: -1,
            },
              h('div', { className: 'dsh-session-move-content' },
                h('div', { className: 'dsh-session-move-header' },
                  h('h2', { className: 'dsh-session-move-title', id: 'session-move-title' },
                    h('span', { className: 'dsh-session-move-title-icon' }, h(MoveIcon, { size: 18 })),
                    h('span', null, t('dialog.title'))
                  ),
                  h('button', {
                    type: 'button',
                    className: 'dsh-session-move-close',
                    'aria-label': t('dialog.cancel'),
                    title: t('dialog.cancel'),
                    disabled: busy,
                    onClick: dismiss,
                  }, h(CloseIcon, { size: 14 }))
                ),
                h('p', { className: 'dsh-session-move-description', id: 'session-move-description' },
                  t('dialog.description', { title, from: request.fromName, to: request.toName })
                ),
                request.running && h('div', { className: 'dsh-session-move-warning', role: 'note' }, t('dialog.running')),
                error !== null && h('div', { className: 'dsh-session-move-error', role: 'alert' }, error),
                busy && h('div', { className: 'dsh-session-move-status', role: 'status' }, t('dialog.pending'))
              ),
              h('div', { className: 'dsh-session-move-footer' },
                h('button', {
                  ref: cancelRef,
                  type: 'button',
                  className: 'dsh-session-move-button',
                  disabled: busy,
                  onClick: dismiss,
                }, t('dialog.cancel')),
                h('button', {
                  type: 'button',
                  className: 'dsh-session-move-button dsh-session-move-button-primary',
                  disabled: busy,
                  onClick: confirm,
                }, t('dialog.confirm'))
              )
            )
          )
        )
      }

      ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
        name: 'contextMenu.icon',
        key: ICON_KEY,
      }, MoveIcon))

      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'session-move.dialog',
        order: 1000,
      }, MoveSessionDialog))

      ctx.effect(() => ctx.contextMenus.register({
        id: 'session.move',
        target: 'session',
        order: 500,
        observe: () => [ctx.locale, ctx.workspaces.list, ctx.sessions.list],
        resolve: (target) => {
          const t = tNow()
          const row = ctx.sessions.list.getSnapshot().byId?.[target.sessionId]
          if (row === undefined) return []
          if (row.origin === 'subagent' || row.origin === 'side') return []
          const items = ctx.workspaces.list.getSnapshot().items
          const owner = items.find(item => item.sessionIds.includes(target.sessionId))
          const rowCwd = typeof row.cwd === 'string' ? row.cwd.replace(/[\\/]+$/, '').toLowerCase() : undefined
          const targets = items.filter((item) => {
            if (owner !== undefined && item.workspaceId === owner.workspaceId) return false
            if (owner === undefined && rowCwd !== undefined
              && typeof item.path === 'string' && item.path.replace(/[\\/]+$/, '').toLowerCase() === rowCwd) return false
            return true
          })
          if (targets.length === 0) return []
          const titles = new Map()
          for (const item of targets) {
            const name = workspaceTitle(item, t)
            titles.set(name, (titles.get(name) ?? 0) + 1)
          }
          return [{
            id: 'move',
            label: t('menu.move'),
            icon: { key: ICON_KEY },
            children: targets.map((item) => {
              const name = workspaceTitle(item, t)
              return {
                id: `to:${item.workspaceId}`,
                label: (titles.get(name) ?? 0) > 1 ? `${name} — ${item.path}` : name,
                run: () => { requestMove(target, item, row, owner) },
              }
            }),
          }]
        },
      }), 'session-move: session menu action')
    }

    return {
      inject: ['slots', 'locale', 'contextMenus', 'connection', 'sessions', 'workspaces'],
      apply,
    }
  },
})
