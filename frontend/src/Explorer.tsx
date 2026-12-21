import { ChevronRight, Folder, FolderOpen, FolderPlus, Pencil, Plus, Trash2, Upload, X } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState, type DragEvent, type FormEvent, type KeyboardEvent } from 'react'
import { checked, endpoint, message, post } from './explorer/api'
import { Dialog } from './explorer/Dialog'
import { basename, createKinds, dirname, displayName, FileIcon, fileLabel, isAttachment, parents, typedPath } from './explorer/files'
import './explorer.css'

export { FileIcon } from './explorer/files'
export { QuickSearch } from './explorer/QuickSearch'

type Props = {
  active: string
  onOpen: (path: string) => void
  beforeAction: () => Promise<void>
  onMove: (path: string, to: string | null) => void
  refresh: number
}
type Entry = { path: string; dir: boolean }
type Listing = { generation: string; entries: Entry[]; error?: string }
type Row = Entry & { depth: number; position: number; size: number }
type Action =
  | { kind: 'create' | 'upload'; directory: string }
  | { kind: 'move' | 'delete'; entry: Entry }
type ContextMenu = { entry: Entry; opener: HTMLButtonElement; x: number; y: number }

const storageKey = 'pkm:explorer:expanded:v1'
const sortName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
const attachments = '.png,.jpg,.jpeg,.gif,.webp,.pdf'

function moveEntry(path: string, to: string) {
  return post('move', { path, to })
}

function dropDestination(source: Entry, directory: string) {
  if (directory === dirname(source.path) || (source.dir &&
    (directory === source.path || directory.startsWith(`${source.path}/`)))) return null
  return directory ? `${directory}/${basename(source.path)}` : basename(source.path)
}

function initialExpanded(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
    return Array.isArray(stored) ? stored.filter((entry): entry is string => typeof entry === 'string') : []
  } catch {
    return []
  }
}

function useListings(expanded: string[], generation: string) {
  const cache = useRef(new Map<string, Listing>())
  const [listings, setListings] = useState(cache.current)

  useEffect(() => {
    const controller = new AbortController()
    const open = new Set(expanded)
    const visible = ['', ...expanded.filter((path) => parents(path).every((parent) => open.has(parent)))]

    async function load(path: string) {
      let listing: Listing
      try {
        const response = await checked(await fetch(endpoint('tree', { path }), { signal: controller.signal }))
        const entries: Entry[] = await response.json()
        entries.sort((a, b) => Number(b.dir) - Number(a.dir) || sortName.compare(basename(a.path), basename(b.path)))
        listing = { generation, entries }
      } catch (error) {
        listing = { generation, entries: [], error: message(error) }
      }
      if (controller.signal.aborted) return
      cache.current = new Map(cache.current).set(path, listing)
      setListings(cache.current)
    }

    for (const path of visible) {
      if (cache.current.get(path)?.generation !== generation) void load(path)
    }
    return () => controller.abort()
  }, [expanded, generation])

  return listings
}

function ExplorerAction({ action, beforeAction, onDone, onClose }: {
  action: Action
  beforeAction: Props['beforeAction']
  onDone: (path: string, opens: boolean) => void
  onClose: () => void
}) {
  const id = useId()
  const busyRef = useRef(false)
  const [prepareDelete] = useState(() => beforeAction)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState<string>()
  const [checking, setChecking] = useState(action.kind === 'delete' && !action.entry.dir)
  const [path, setPath] = useState(() => {
    if ('entry' in action) return action.entry.path
    return action.directory ? `${action.directory}/` : ''
  })
  const [kind, setKind] = useState<number | 'folder'>(0)
  const [file, setFile] = useState<File>()
  const title = { create: 'Create item', upload: 'Upload attachment', move: 'Rename or move', delete: 'Delete item' }[action.kind]
  const submitLabel = { create: 'Create', upload: 'Upload', move: 'Move', delete: 'Delete' }[action.kind]
  const resolved = action.kind === 'create' && kind !== 'folder' && path && !path.endsWith('/')
    ? typedPath(path, createKinds[kind]) : path

  useEffect(() => {
    if (action.kind !== 'delete' || action.entry.dir) return
    const controller = new AbortController()
    const path = action.entry.path

    async function readRevision() {
      try {
        await prepareDelete()
        if (controller.signal.aborted) return
        const response = await checked(await fetch(endpoint('file', { path }), {
          cache: 'no-store',
          signal: controller.signal,
        }))
        const etag = response.headers.get('ETag')
        await response.body?.cancel()
        if (!etag) throw new Error('The server did not provide a file revision.')
        if (!controller.signal.aborted) setRevision(etag)
      } catch (error) {
        if (!controller.signal.aborted) setError(message(error))
      } finally {
        if (!controller.signal.aborted) setChecking(false)
      }
    }

    void readRevision()
    return () => controller.abort()
  }, [action, prepareDelete])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busyRef.current || checking) return
    if (action.kind !== 'delete' && (!path.trim() || path.endsWith('/'))) {
      setError('Enter a complete destination path.')
      return
    }
    if (action.kind === 'move' && path === action.entry.path) {
      onClose()
      return
    }
    if (action.kind === 'upload' && (!file || !isAttachment(path))) {
      setError('Choose an attachment and use a supported file extension.')
      return
    }
    if (action.kind === 'delete' && !action.entry.dir && !revision) return

    busyRef.current = true
    setBusy(true)
    setError('')
    try {
      await beforeAction()
      switch (action.kind) {
        case 'create':
          await post('create', { path: resolved, dir: kind === 'folder' })
          break
        case 'upload':
          await checked(await fetch(endpoint('upload', { path }), {
            method: 'POST',
            headers: { 'X-PKM': '1' },
            body: file,
          }))
          break
        case 'move':
          await moveEntry(action.entry.path, path)
          break
        case 'delete':
          await post('delete', { path: action.entry.path, revision })
          break
      }
    } catch (error) {
      setError(message(error))
      return
    } finally {
      busyRef.current = false
      setBusy(false)
    }
    onDone(resolved, action.kind === 'upload' || (action.kind === 'create' && kind !== 'folder'))
  }

  function close() {
    if (!busyRef.current) onClose()
  }

  return (
    <Dialog labelledBy={`${id}-title`} onClose={close}>
      <header className="pkm-dialog-header">
        <h2 id={`${id}-title`}>{title}</h2>
        <button type="button" className="pkm-icon-button" aria-label="Close dialog" disabled={busy} onClick={close}>
          <X size={17} aria-hidden />
        </button>
      </header>
      <form className="pkm-explorer-form" onSubmit={(event) => void submit(event)}>
        {action.kind === 'create' && (
          <fieldset className="pkm-create-types" disabled={busy}>
            <legend>Type</legend>
            <div className="pkm-type-options">
              {createKinds.map(({ label, Icon, tone }, index) => (
                <label key={label}>
                  <input type="radio" name={`${id}-kind`} checked={kind === index} onChange={() => setKind(index)} />
                  <Icon size={17} className={`pkm-file-icon--${tone}`} aria-hidden />
                  {label}
                </label>
              ))}
              <label>
                <input type="radio" name={`${id}-kind`} checked={kind === 'folder'} onChange={() => setKind('folder')} />
                <FolderPlus size={17} className="pkm-folder-icon" aria-hidden />
                Folder
              </label>
            </div>
          </fieldset>
        )}
        {action.kind === 'upload' && (
          <label className="pkm-explorer-field">
            Attachment
            <input
              data-initial-focus
              type="file"
              accept={attachments}
              disabled={busy}
              onChange={(event) => {
                const selected = event.currentTarget.files?.[0]
                setFile(selected)
                if (selected) setPath([action.directory, selected.name].filter(Boolean).join('/'))
              }}
            />
            <small>PNG, JPEG, GIF, WebP, AVIF or PDF</small>
          </label>
        )}
        {action.kind !== 'delete' ? (
          <label className="pkm-explorer-field">
            {action.kind === 'create' ? 'Path' : 'Destination path'}
            <input
              data-initial-focus={action.kind !== 'upload' ? '' : undefined}
              type="text"
              spellCheck={false}
              autoComplete="off"
              disabled={busy}
              value={path}
              onChange={(event) => setPath(event.currentTarget.value)}
              placeholder={action.kind === 'create' ? 'IT/Network/HTTP' : undefined}
              aria-describedby={`${id}-path-help`}
            />
            <small id={`${id}-path-help`}>
              {action.kind === 'create'
                ? (path !== resolved ? `Creates ${resolved}` : 'Use / for nested folders.')
                : 'Relative to the workspace root.'}
            </small>
          </label>
        ) : (
          <div className="pkm-delete-copy">
            <p>Delete <strong>{action.entry.path}</strong>?</p>
            <p>{action.entry.dir ? 'Only empty folders can be deleted.' : 'This removes the file from the workspace.'}</p>
            {checking && <p role="status">Checking file revision…</p>}
          </div>
        )}
        {error && <div className="pkm-explorer-error" role="alert">{error}</div>}
        <footer className="pkm-dialog-actions">
          <button type="button" data-initial-focus={action.kind === 'delete' ? '' : undefined} disabled={busy} onClick={close}>
            Cancel
          </button>
          <button
            type="submit"
            className={action.kind === 'delete' ? 'pkm-danger-button' : 'pkm-primary-button'}
            disabled={busy || checking || (action.kind === 'delete' && !action.entry.dir && !revision)}
          >
            {busy ? 'Working…' : submitLabel}
          </button>
        </footer>
      </form>
    </Dialog>
  )
}

export function Explorer({ active, onOpen, beforeAction, onMove, refresh }: Props) {
  const buttons = useRef(new Map<string, HTMLButtonElement>())
  const menuId = useId()
  const menuPanel = useRef<HTMLDivElement>(null)
  const dragSource = useRef<Entry | null>(null)
  const [expanded, setExpanded] = useState(initialExpanded)
  const [cursor, setCursor] = useState<string | null>(null)
  const [action, setAction] = useState<Action | null>(null)
  const [menu, setMenu] = useState<ContextMenu | null>(null)
  const [dragging, setDragging] = useState(false)
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const [moving, setMoving] = useState(false)
  const [moveError, setMoveError] = useState('')
  const [version, setVersion] = useState(0)
  const generation = `${refresh}:${version}`
  const listings = useListings(expanded, generation)
  const open = new Set(expanded)
  const rows: Row[] = []

  function collect(path: string, depth: number) {
    const entries = listings.get(path)?.entries ?? []
    entries.forEach((entry, index) => {
      rows.push({ ...entry, depth, position: index + 1, size: entries.length })
      if (entry.dir && open.has(entry.path)) collect(entry.path, depth + 1)
    })
  }
  collect('', 1)

  useEffect(() => {
    const ancestors = parents(active)
    setExpanded((current) => ancestors.every((dir) => current.includes(dir))
      ? current : [...new Set([...current, ...ancestors])])
  }, [active])

  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(expanded))
    } catch {
      // The tree is still usable when storage is disabled.
    }
  }, [expanded])

  useLayoutEffect(() => {
    const panel = menuPanel.current
    if (!menu || !panel) return
    const bounds = panel.getBoundingClientRect()
    panel.style.left = `${Math.max(4, Math.min(menu.x, window.innerWidth - bounds.width - 4))}px`
    panel.style.top = `${Math.max(4, Math.min(menu.y, window.innerHeight - bounds.height - 4))}px`
    panel.querySelector('button')?.focus({ preventScroll: true })

    function dismissOutside(event: PointerEvent) {
      if (event.target instanceof Node && panel?.contains(event.target)) return
      setMenu(null)
    }

    function dismissOnLayoutChange() {
      menu?.opener.focus({ preventScroll: true })
      setMenu(null)
    }

    document.addEventListener('pointerdown', dismissOutside, true)
    window.addEventListener('resize', dismissOnLayoutChange)
    window.addEventListener('scroll', dismissOnLayoutChange, true)
    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true)
      window.removeEventListener('resize', dismissOnLayoutChange)
      window.removeEventListener('scroll', dismissOnLayoutChange, true)
    }
  }, [menu])

  const selected = rows.find((row) => row.path === cursor) ?? rows.find((row) => row.path === active)
  const tabStop = selected ?? rows[0]
  const directory = selected?.dir ? selected.path : dirname(selected?.path ?? '')

  function toggle(path: string) {
    setExpanded((current) => current.includes(path) ? current.filter((dir) => dir !== path) : [...current, path])
  }

  function activate(row: Row) {
    setCursor(row.path)
    if (row.dir) toggle(row.path)
    else onOpen(row.path)
  }

  function reconcileMove(source: string, destination: string | null) {
    setExpanded((current) => {
      const next = new Set(destination ? parents(destination) : [])
      for (const dir of current) {
        if (dir !== source && !dir.startsWith(`${source}/`)) next.add(dir)
        else if (destination) next.add(destination + dir.slice(source.length))
      }
      return [...next]
    })
    setCursor(destination ?? dirname(source))
    onMove(source, destination)
  }

  function changed() {
    setVersion((previous) => previous + 1)
    window.dispatchEvent(new Event('pkm:changed'))
  }

  function confirm(path: string, opens: boolean) {
    if (!action) return
    if ('entry' in action) {
      reconcileMove(action.entry.path, action.kind === 'delete' ? null : path)
    } else {
      setExpanded((current) => [...new Set([...current, ...parents(path)])])
      setCursor(path)
      if (opens) onOpen(path)
    }
    setAction(null)
    changed()
  }

  function openMenu(entry: Entry, opener: HTMLButtonElement, point?: { x: number; y: number }) {
    if (moving) return
    const bounds = opener.getBoundingClientRect()
    setCursor(entry.path)
    setMenu({ entry, opener, x: point?.x ?? bounds.left, y: point?.y ?? bounds.bottom })
  }

  function closeMenu() {
    menu?.opener.focus({ preventScroll: true })
    setMenu(null)
  }

  function startDrag(event: DragEvent<HTMLButtonElement>, source: Entry) {
    if (moving || action) {
      event.preventDefault()
      return
    }
    // The transfer carries a placeholder for browsers that need one. Only the
    // row set by this Explorer can supply the source path.
    event.dataTransfer.setData('application/x-pkm-item', 'move')
    event.dataTransfer.effectAllowed = 'move'
    dragSource.current = source
    setDragging(true)
    setMenu(null)
  }

  function endDrag() {
    dragSource.current = null
    setDragging(false)
    setDropTarget(null)
  }

  function dropDirectory(event: DragEvent<HTMLElement>) {
    return event.target instanceof Element
      ? event.target.closest('[data-drop-directory]')?.getAttribute('data-drop-directory') ?? null
      : null
  }

  function dragOver(event: DragEvent<HTMLElement>) {
    if (action) return
    const source = dragSource.current
    const directory = dropDirectory(event)
    const allowed = source && directory !== null && dropDestination(source, directory) !== null
    event.dataTransfer.dropEffect = allowed ? 'move' : 'none'
    event.preventDefault()
    if (source) setDropTarget(allowed ? directory : null)
  }

  async function drop(event: DragEvent<HTMLElement>) {
    if (action) return
    event.preventDefault()
    const source = dragSource.current
    const directory = dropDirectory(event)
    endDrag()
    if (moving || !source || directory === null || !buttons.current.has(source.path)) return
    const destination = dropDestination(source, directory)
    if (destination === null) return

    setMoveError('')
    setMoving(true)
    try {
      await beforeAction()
      await moveEntry(source.path, destination)
      reconcileMove(source.path, destination)
      changed()
    } catch (error) {
      setMoveError(message(error))
    } finally {
      setMoving(false)
    }
  }

  function navigate(event: KeyboardEvent<HTMLButtonElement>, row: Row, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault()
      openMenu(row, event.currentTarget)
      return
    }
    let target: Row | undefined
    switch (event.key) {
      case 'ArrowDown':
        target = rows[index + 1]
        break
      case 'ArrowUp':
        target = rows[index - 1]
        break
      case 'ArrowRight':
        if (row.dir && !open.has(row.path)) toggle(row.path)
        else if (rows[index + 1]?.depth > row.depth) target = rows[index + 1]
        break
      case 'ArrowLeft':
        if (row.dir && open.has(row.path)) toggle(row.path)
        else target = rows.find(({ path }) => path === dirname(row.path))
        break
      case 'Home':
        target = rows[0]
        break
      case 'End':
        target = rows.at(-1)
        break
      case 'F2':
        if (!moving) setAction({ kind: 'move', entry: row })
        break
      case 'Delete':
        if (!moving) setAction({ kind: 'delete', entry: row })
        break
      default:
        return
    }
    event.preventDefault()
    if (target) buttons.current.get(target.path)?.focus()
  }

  function listingStatus(path: string, depth: number) {
    const listing = listings.get(path)
    if (listing?.entries.length) return null
    const pending = !listing || listing.generation !== generation
    return (
      <div className="pkm-tree-status" role="none" style={{ paddingInlineStart: 10 + depth * 14 }}>
        <span role={listing?.error && !pending ? 'alert' : 'status'}>
          {pending ? 'Loading…' : listing.error || (path ? 'Empty folder' : 'No files yet')}
        </span>
        {listing?.error && !pending && <button type="button" onClick={() => setVersion((value) => value + 1)}>Retry</button>}
      </div>
    )
  }

  return (
    <section
      className="pkm-explorer"
      aria-label="Workspace explorer"
      onDragOver={dragOver}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDropTarget(null)
      }}
      onDragEnd={endDrag}
      onDrop={(event) => void drop(event)}
    >
      <div className="pkm-explorer-toolbar" role="group" aria-label="File and folder actions">
        <button type="button" className="pkm-toolbar-button" disabled={moving} onClick={() => setAction({ kind: 'create', directory })}>
          <Plus size={16} aria-hidden /> New
        </button>
        <button type="button" className="pkm-toolbar-button" disabled={moving} onClick={() => setAction({ kind: 'upload', directory })}>
          <Upload size={15} aria-hidden /> Upload
        </button>
        <span className="pkm-toolbar-spacer" />
        <button
          type="button"
          className="pkm-icon-button"
          title={selected ? `Rename or move ${basename(selected.path)} (F2)` : 'Rename or move'}
          aria-label={selected ? `Rename or move ${fileLabelFor(selected)}` : 'Rename or move'}
          disabled={!selected || moving}
          onClick={() => selected && setAction({ kind: 'move', entry: selected })}
        >
          <Pencil size={15} aria-hidden />
        </button>
        <button
          type="button"
          className="pkm-icon-button"
          title={selected ? `Delete ${basename(selected.path)}` : 'Delete'}
          aria-label={selected ? `Delete ${fileLabelFor(selected)}` : 'Delete'}
          disabled={!selected || moving}
          onClick={() => selected && setAction({ kind: 'delete', entry: selected })}
        >
          <Trash2 size={15} aria-hidden />
        </button>
      </div>
      {moving && <div className="pkm-explorer-move-status" role="status">Moving item…</div>}
      {moveError && <div className="pkm-explorer-error pkm-explorer-move-status" role="alert">{moveError}</div>}
      <div className="pkm-tree" role="tree" aria-label="Workspace files">
        {listingStatus('', 0)}
        {rows.map((row, index) => {
          const isOpen = row.dir && open.has(row.path)
          const FolderIcon = isOpen ? FolderOpen : Folder
          return (
            <div key={row.path} role="none">
              <div
                className="pkm-tree-item"
                role="none"
                data-drop-directory={row.dir ? row.path : undefined}
                data-drop-target={row.path === dropTarget}
                onContextMenu={(event) => {
                  event.preventDefault()
                  const opener = buttons.current.get(row.path)
                  if (opener) openMenu(row, opener, event.clientX || event.clientY
                    ? { x: event.clientX, y: event.clientY } : undefined)
                }}
              >
                <button
                  type="button"
                  role="treeitem"
                  className="pkm-tree-row"
                  ref={(element) => {
                    if (element) buttons.current.set(row.path, element)
                    else buttons.current.delete(row.path)
                  }}
                  aria-label={fileLabelFor(row)}
                  aria-expanded={row.dir ? isOpen : undefined}
                  aria-current={row.path === active ? 'page' : undefined}
                  aria-selected={row.path === selected?.path}
                  aria-level={row.depth}
                  aria-posinset={row.position}
                  aria-setsize={row.size}
                  tabIndex={row.path === tabStop?.path ? 0 : -1}
                  title={row.path}
                  style={{ paddingInlineStart: `min(${6 + (row.depth - 1) * 14}px, 30%)` }}
                  draggable={!moving}
                  onFocus={() => setCursor(row.path)}
                  onClick={() => activate(row)}
                  onKeyDown={(event) => navigate(event, row, index)}
                  onDragStart={(event) => startDrag(event, row)}
                >
                  {row.dir
                    ? <ChevronRight className="pkm-tree-chevron" data-open={isOpen} size={13} aria-hidden />
                    : <span className="pkm-tree-placeholder" />}
                  {row.dir
                    ? <FolderIcon size={16} strokeWidth={1.75} className="pkm-folder-icon" aria-hidden />
                    : <FileIcon path={row.path} />}
                  <span className="pkm-tree-name">{row.dir ? basename(row.path) : displayName(row.path)}</span>
                </button>
                <button
                  type="button"
                  className="pkm-icon-button pkm-tree-more"
                  aria-label={`More actions for ${fileLabelFor(row)}`}
                  aria-haspopup="menu"
                  aria-expanded={menu?.entry.path === row.path}
                  aria-controls={menu?.entry.path === row.path ? menuId : undefined}
                  tabIndex={-1}
                  title="More actions"
                  disabled={moving}
                  onClick={(event) => openMenu(row, event.currentTarget)}
                >
                  <span aria-hidden>…</span>
                </button>
              </div>
              {isOpen && listingStatus(row.path, row.depth + 1)}
            </div>
          )
        })}
      </div>
      {dragging && (
        <div className="pkm-tree-root-drop" data-drop-directory="" data-drop-target={dropTarget === ''}>
          <Folder size={16} aria-hidden /> Workspace root
        </div>
      )}
      {menu && (
        <div
          ref={menuPanel}
          id={menuId}
          className="pkm-tree-menu"
          role="menu"
          aria-label={`Actions for ${fileLabelFor(menu.entry)}`}
          onBlur={() => setMenu(null)}
          onKeyDown={(event) => {
            if (event.key === 'Tab' || event.key === 'Escape') {
              if (event.key === 'Escape') event.preventDefault()
              closeMenu()
            } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
              event.preventDefault()
            }
          }}
        >
          <button type="button" role="menuitem" tabIndex={-1} onClick={() => {
            closeMenu()
            setAction({ kind: 'move', entry: menu.entry })
          }}>
            <Pencil size={15} aria-hidden /> Rename or move
          </button>
        </div>
      )}
      {action && <ExplorerAction action={action} beforeAction={beforeAction} onDone={confirm} onClose={() => setAction(null)} />}
    </section>
  )
}

function fileLabelFor(entry: Entry) {
  return entry.dir ? `${basename(entry.path)}, folder` : fileLabel(entry.path)
}
