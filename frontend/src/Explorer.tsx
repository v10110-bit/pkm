import { pointerIntersection, type CollisionDetector } from '@dnd-kit/collision'
import { Feedback, PointerActivationConstraints, PointerSensor } from '@dnd-kit/dom'
import { DragDropProvider, useDraggable, useDroppable, type DragEndEvent } from '@dnd-kit/react'
import { ChevronRight, Folder, FolderOpen, FolderPlus, Pencil, Plus, Trash2, X } from 'lucide-react'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { checked, endpoint, message, post } from './explorer/api'
import { Dialog } from './explorer/Dialog'
import { basename, createKinds, dirname, displayName, FileIcon, fileLabel, isUploadable, parents, typedPath, uploadExtensions } from './explorer/files'
import { tabDropAt, type TabDrop } from './tabPlacement'
import './explorer.css'

export { FileIcon } from './explorer/files'
export { QuickSearch } from './explorer/QuickSearch'

type Props = {
  active: string
  onOpen: (path: string) => void
  onTabHover: (target: TabDrop | null) => void
  onTabDrop: (path: string, target: TabDrop) => void
  beforeAction: () => Promise<void>
  onMove: (path: string, to: string | null) => void
  refresh: number
  header: (newButton: ReactNode) => ReactNode
  navigation: ReactNode
  alternatePanel?: ReactNode
}
type Entry = { path: string; dir: boolean }
type Listing = { generation: string; entries: Entry[]; error?: string }
type Row = Entry & { depth: number; position: number; size: number }
type Action =
  | { kind: 'create'; directory: string }
  | { kind: 'move' | 'delete'; entry: Entry }
type ContextMenu = { entry: Entry; opener: HTMLButtonElement; x: number; y: number }

const storageKey = 'pkm:explorer:expanded:v1'
const sortName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
const rootDropId = -1
const explorerSensors = [
  PointerSensor.configure({
    preventActivation: (event) => event.pointerType === 'touch',
    activationConstraints: () => [new PointerActivationConstraints.Distance({ value: 6 })],
  }),
]
const explorerFeedback = Feedback.configure({ dropAnimation: null })

function dropZoneAt(x: number, y: number) {
  return document.elementFromPoint(x, y)?.closest('[data-drop-directory]')
}

const treeCollision: CollisionDetector = (input) => {
  const collision = pointerIntersection(input)
  if (!collision) return null
  const { x, y } = input.dragOperation.position.current
  // A row's rectangle can extend past the scrolling tree or be covered by UI.
  const zone = dropZoneAt(x, y)
  const id = zone?.getAttribute('data-drop-entry') ?? (zone ? rootDropId : null)
  return id === input.droppable.id ? collision : null
}

function moveEntry(path: string, to: string) {
  return post('move', { path, to })
}

async function uploadFile(path: string, file: File) {
  await checked(await fetch(endpoint('upload', { path }), {
    method: 'POST',
    headers: { 'X-PKM': '1' },
    body: file,
  }))
}

function uploadDirectory(target: EventTarget | null) {
  return target instanceof Element
    ? target.closest('[data-drop-entry], .pkm-tree')?.getAttribute('data-upload-directory') ?? null
    : null
}

function dropDestination(source: Entry, directory: string) {
  if (directory === dirname(source.path) || (source.dir &&
    (directory === source.path || directory.startsWith(`${source.path}/`)))) return null
  return directory ? `${directory}/${basename(source.path)}` : basename(source.path)
}

function ExplorerTree({ tree, source, externalTarget, children }: {
  tree: RefObject<HTMLDivElement | null>
  source: Entry | null
  externalTarget: boolean
  children: ReactNode
}) {
  const { isDropTarget } = useDroppable({ id: rootDropId, element: tree, collisionDetector: treeCollision })
  return (
    <div
      ref={tree}
      className="pkm-tree"
      role="tree"
      aria-label="Workspace files"
      data-drop-directory=""
      data-upload-directory=""
      data-drop-target={externalTarget || (isDropTarget && source !== null && dropDestination(source, '') !== null)}
    >
      {children}
    </div>
  )
}

function ExplorerRow({ row, open, current, selected, tabStop, busy, source, externalTarget, buttons, children,
  onExpand, onFocus, onActivate, onKeyDown, onMenu }: {
  row: Row
  open: boolean
  current: boolean
  selected: boolean
  tabStop: boolean
  busy: boolean
  source: Entry | null
  externalTarget: boolean
  buttons: Map<string, HTMLButtonElement>
  children: ReactNode
  onExpand: (path: string) => void
  onFocus: (path: string) => void
  onActivate: (row: Row) => void
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void
  onMenu: (entry: Entry, opener: HTMLButtonElement, point?: { x: number; y: number }) => void
}) {
  const { dir, path } = row
  const directory = dir ? path : dirname(path)
  const { ref: dragRef, isDragSource } = useDraggable({ id: path, disabled: busy })
  const { ref: dropRef, isDropTarget } = useDroppable({ id: path, collisionDetector: treeCollision })
  const press = useRef<{ x: number; y: number; timer: number } | null>(null)
  const held = useRef(false)
  // Invalid rows still participate in hit testing so a self/descendant drop cannot fall through.
  const highlighted = externalTarget || (isDropTarget && source !== null && dropDestination(source, directory) !== null)
  const attachButton = useCallback((element: HTMLButtonElement | null) => {
    dragRef(element)
    if (element) buttons.set(path, element)
    else buttons.delete(path)
  }, [buttons, dragRef, path])

  useEffect(() => {
    if (!dir || open || !highlighted) return
    const timer = window.setTimeout(() => onExpand(path), 600)
    return () => window.clearTimeout(timer)
  }, [dir, open, highlighted, onExpand, path])

  function cancelPress() {
    if (press.current) window.clearTimeout(press.current.timer)
    press.current = null
  }

  useEffect(() => cancelPress, [])

  const FolderIcon = open ? FolderOpen : Folder
  return (
    <div ref={dropRef} role="none" data-drop-entry={path} data-drop-directory={directory}
      data-upload-directory={dir ? path : undefined}>
      <div
        className="pkm-tree-item"
        role="none"
        data-drop-target={highlighted}
        onContextMenu={(event) => {
          event.preventDefault()
          if (press.current) held.current = true
          cancelPress()
          if (busy) return
          const opener = buttons.get(path)
          if (opener) onMenu(row, opener, event.clientX || event.clientY
            ? { x: event.clientX, y: event.clientY } : undefined)
        }}
      >
        <button
          type="button"
          role="treeitem"
          className="pkm-tree-row"
          ref={attachButton}
          aria-label={fileLabelFor(row)}
          aria-expanded={dir ? open : undefined}
          aria-current={current ? 'page' : undefined}
          aria-selected={selected}
          aria-level={row.depth}
          aria-posinset={row.position}
          aria-setsize={row.size}
          tabIndex={tabStop ? 0 : -1}
          title={path}
          style={{ paddingInlineStart: `min(${6 + (row.depth - 1) * 14}px, 30%)` }}
          onFocus={() => onFocus(path)}
          onPointerDown={(event) => {
            cancelPress()
            held.current = false
            if (event.pointerType !== 'touch' || busy || source) return
            const { clientX: x, clientY: y, currentTarget: opener } = event
            press.current = { x, y, timer: window.setTimeout(() => {
              press.current = null
              held.current = true
              onMenu(row, opener, { x, y })
            }, 550) }
          }}
          onPointerMove={(event) => {
            if (press.current && Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 10) {
              cancelPress()
            }
          }}
          onPointerUp={cancelPress}
          onPointerCancel={cancelPress}
          onClick={(event) => {
            if ((!held.current || event.detail === 0) && !source && !isDragSource) onActivate(row)
          }}
          onKeyDown={onKeyDown}
        >
          {dir
            ? <ChevronRight className="pkm-tree-chevron" data-open={open} size={13} aria-hidden />
            : <span className="pkm-tree-placeholder" />}
          {dir
            ? <FolderIcon size={16} strokeWidth={1.75} className="pkm-folder-icon" aria-hidden />
            : <FileIcon path={path} />}
          <span className="pkm-tree-name">{dir ? basename(path) : displayName(path)}</span>
        </button>
      </div>
      {children}
    </div>
  )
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
  const filePicker = useRef<HTMLInputElement>(null)
  const [prepareDelete] = useState(() => beforeAction)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState<string>()
  const [checking, setChecking] = useState(action.kind === 'delete' && !action.entry.dir)
  const [fileOver, setFileOver] = useState(false)
  const [path, setPath] = useState(() => {
    if ('entry' in action) return action.entry.path
    return action.directory ? `${action.directory}/` : ''
  })
  const [selection, setSelection] = useState<number | 'folder' | File>()
  const file = selection instanceof File ? selection : undefined
  const title = { create: 'Create item', move: 'Rename', delete: 'Delete item' }[action.kind]
  const submitLabel = { create: file ? 'Add' : 'Create', move: 'Rename', delete: 'Delete' }[action.kind]
  const resolved = action.kind === 'create' && typeof selection === 'number' && path && !path.endsWith('/')
    ? typedPath(path, createKinds[selection]) : path

  function chooseType(type: number | 'folder') {
    if (action.kind !== 'create') return
    if (file) setPath(action.directory ? `${action.directory}/` : '')
    setSelection(type)
    setError('')
  }

  function chooseFile(files: FileList | null) {
    if (action.kind !== 'create' || busyRef.current || !files?.length) return
    if (files.length !== 1) {
      setError('Add one file at a time.')
      return
    }
    const chosen = files[0]
    if (!isUploadable(chosen.name)) {
      setError('Choose Markdown, Mermaid, Excalidraw, PNG, JPEG, GIF, WebP, or PDF.')
      return
    }
    setSelection(chosen)
    setPath([action.directory, chosen.name].filter(Boolean).join('/'))
    setError('')
  }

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
    if (action.kind === 'create' && selection === undefined) return
    if (action.kind !== 'delete' && (!path.trim() || path.endsWith('/'))) {
      setError('Enter a complete destination path.')
      return
    }
    if (action.kind === 'move' && path === action.entry.path) {
      onClose()
      return
    }
    if (file && !isUploadable(path)) {
      setError('Use a supported file extension.')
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
          if (file) {
            await uploadFile(path, file)
          } else {
            await post('create', { path: resolved, dir: selection === 'folder' })
          }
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
    onDone(resolved, action.kind === 'create' && selection !== 'folder')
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
                  <input type="radio" name={`${id}-kind`} checked={selection === index} onChange={() => chooseType(index)} />
                  <Icon size={17} className={`pkm-file-icon--${tone}`} aria-hidden />
                  {label}
                </label>
              ))}
              <label>
                <input type="radio" name={`${id}-kind`} checked={selection === 'folder'} onChange={() => chooseType('folder')} />
                <FolderPlus size={17} className="pkm-folder-icon" aria-hidden />
                Folder
              </label>
            </div>
          </fieldset>
        )}
        {action.kind === 'create' && (
          <div className="pkm-file-picker">
            <button type="button" className="pkm-file-drop" aria-label="Choose a file" aria-describedby={`${id}-drop-hint`}
              data-file-over={fileOver}
              onClick={() => { if (!busy) filePicker.current?.click() }}
              aria-disabled={busy}
              onDragOver={(event) => {
                if (!event.dataTransfer.types.includes('Files')) return
                event.preventDefault()
                event.dataTransfer.dropEffect = busy ? 'none' : 'copy'
                setFileOver(!busy)
              }}
              onDragLeave={() => setFileOver(false)}
              onDrop={(event) => {
                event.preventDefault()
                setFileOver(false)
                chooseFile(event.dataTransfer.files)
              }}>
              <Plus size={24} aria-hidden />
              <span id={`${id}-drop-hint`}>{file ? file.name : 'Drop a file or choose one'}</span>
            </button>
            <input ref={filePicker} type="file" accept={uploadExtensions} hidden
              onChange={(event) => {
                chooseFile(event.currentTarget.files)
                event.currentTarget.value = ''
              }} />
          </div>
        )}
        {action.kind !== 'delete' ? (
          <label className="pkm-explorer-field">
            <span id={`${id}-path-label`}>{action.kind === 'create' ? 'Path' : 'Destination path'}</span>
            <input
              data-initial-focus={action.kind === 'move' ? '' : undefined}
              type="text"
              spellCheck={false}
              autoComplete="off"
              disabled={busy || (action.kind === 'create' && selection === undefined)}
              value={path}
              onChange={(event) => setPath(event.currentTarget.value)}
              placeholder={action.kind === 'create' ? 'IT/Network/HTTP' : undefined}
              aria-labelledby={`${id}-path-label`}
              aria-describedby={`${id}-path-help`}
            />
            <small id={`${id}-path-help`}>
              {action.kind === 'create'
                ? (path !== resolved ? `Creates ${resolved}` : 'Use / for nested folders.')
                 : action.kind === 'move' ? 'Change the folder path to move this item.' : 'Relative to the workspace root.'}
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
            disabled={busy || checking || (action.kind === 'create' && selection === undefined)
              || (action.kind === 'delete' && !action.entry.dir && !revision)}
          >
            {busy ? 'Working…' : submitLabel}
          </button>
        </footer>
      </form>
    </Dialog>
  )
}

export function Explorer({ active, onOpen, onTabHover, onTabDrop, beforeAction, onMove, refresh, header, navigation, alternatePanel }: Props) {
  const buttons = useRef(new Map<string, HTMLButtonElement>())
  const menuPanel = useRef<HTMLDivElement>(null)
  const tree = useRef<HTMLDivElement>(null)
  const transferPending = useRef(false)
  const [expanded, setExpanded] = useState(initialExpanded)
  const [cursor, setCursor] = useState<string | null>(null)
  const [action, setAction] = useState<Action | null>(null)
  const [menu, setMenu] = useState<ContextMenu | null>(null)
  const [dragSource, setDragSource] = useState<Entry | null>(null)
  const [transfer, setTransfer] = useState<'move' | 'upload' | null>(null)
  const [transferError, setTransferError] = useState('')
  const [externalTarget, setExternalTarget] = useState<string | null>(null)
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
  const actionsDisabled = transfer !== null || dragSource !== null

  const expand = useCallback((path: string) => {
    setExpanded((current) => current.includes(path) ? current : [...current, path])
  }, [])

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
    if (actionsDisabled) return
    const bounds = opener.getBoundingClientRect()
    setCursor(entry.path)
    setMenu({ entry, opener, x: point?.x ?? bounds.left, y: point?.y ?? bounds.bottom })
  }

  function closeMenu() {
    menu?.opener.focus({ preventScroll: true })
    setMenu(null)
  }

  async function importFiles(directory: string, files: File[]) {
    if (transferPending.current || dragSource || action || !files.length) return
    transferPending.current = true
    setTransferError('')
    setTransfer('upload')
    let imported = 0
    const failures: string[] = []
    try {
      await beforeAction()
      for (const file of files) {
        try {
          if (!isUploadable(file.name) || /[/\\]/.test(file.name)) throw new Error('Unsupported file name or type.')
          await uploadFile(directory ? `${directory}/${file.name}` : file.name, file)
          imported++
        } catch (error) {
          failures.push(`${file.name}: ${message(error)}`)
        }
      }
      if (imported) {
        if (directory) expand(directory)
        changed()
      }
      if (failures.length) {
        setTransferError(`Could not add ${failures.length} ${failures.length === 1 ? 'file' : 'files'}. ${failures.slice(0, 3).join(' ')}`)
      }
    } catch (error) {
      setTransferError(message(error))
    } finally {
      transferPending.current = false
      setTransfer(null)
    }
  }

  async function drop({ operation, canceled, nativeEvent }: DragEndEvent) {
    setDragSource(null)
    onTabHover(null)
    if (canceled || transferPending.current || action) return
    const source = rows.find(({ path }) => path === operation.source?.id)
    // Re-hit-test at release: auto-scroll or a last pointer move can precede
    // dnd-kit's next collision update.
    const hit = nativeEvent instanceof PointerEvent
      ? document.elementFromPoint(nativeEvent.clientX, nativeEvent.clientY)
      : operation.target?.element
    const placement = source && !source.dir && nativeEvent instanceof PointerEvent
      ? tabDropAt(hit ?? null, nativeEvent.clientX) : null
    if (source && placement) {
      onTabDrop(source.path, placement)
      return
    }
    const zone = hit?.closest('[data-drop-directory]')
    const directory = zone && tree.current?.contains(zone) ? zone.getAttribute('data-drop-directory') : null
    if (!source || directory === null) return
    const destination = dropDestination(source, directory)
    if (destination === null) return

    transferPending.current = true
    setTransferError('')
    setTransfer('move')
    try {
      await beforeAction()
      await moveEntry(source.path, destination)
      reconcileMove(source.path, destination)
      changed()
    } catch (error) {
      setTransferError(message(error))
    } finally {
      transferPending.current = false
      setTransfer(null)
    }
  }

  function navigate(event: KeyboardEvent<HTMLButtonElement>, row: Row, index: number) {
    if (dragSource || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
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
        if (!transfer) setAction({ kind: 'move', entry: row })
        break
      case 'Delete':
        if (!transfer) setAction({ kind: 'delete', entry: row })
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
    <section className="pkm-explorer" aria-label="Workspace explorer" data-dragging-file={!!dragSource && !dragSource.dir}
      onDragOver={(event) => {
        if (event.defaultPrevented || !event.dataTransfer.types.includes('Files')) return
        event.preventDefault()
        const target = actionsDisabled || action ? null : uploadDirectory(event.target)
        event.dataTransfer.dropEffect = target === null ? 'none' : 'copy'
        setExternalTarget(target)
      }}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
          setExternalTarget(null)
        }
      }}
      onDrop={(event) => {
        if (event.defaultPrevented || !event.dataTransfer.types.includes('Files')) return
        event.preventDefault()
        setExternalTarget(null)
        const target = uploadDirectory(event.target)
        if (target !== null) void importFiles(target, Array.from(event.dataTransfer.files))
      }}>
      {header(<button type="button" aria-label="New" title="New file or folder" disabled={actionsDisabled}
        onClick={() => setAction({ kind: 'create', directory })}><Plus size={17} aria-hidden /></button>)}
      {navigation}
      {transfer && <div className="pkm-explorer-move-status" role="status">{transfer === 'move' ? 'Moving item…' : 'Adding files…'}</div>}
      {transferError && <div className="pkm-explorer-error pkm-explorer-move-status" role="alert">{transferError}</div>}
      {alternatePanel ?? <DragDropProvider
        sensors={explorerSensors}
        plugins={(defaults) => [...defaults.filter((plugin) => plugin !== Feedback), explorerFeedback]}
        onDragStart={({ operation }) => {
          setDragSource(rows.find(({ path }) => path === operation.source?.id) ?? null)
          setMenu(null)
        }}
        onDragMove={({ operation, nativeEvent }) => {
          if (!dragSource || dragSource.dir) return
          const {x,y} = operation.position.current
          const point = nativeEvent instanceof PointerEvent ? {x:nativeEvent.clientX,y:nativeEvent.clientY} : {x,y}
          onTabHover(tabDropAt(document.elementFromPoint(point.x,point.y), point.x))
        }}
        onDragEnd={(event) => void drop(event)}
      >
        <ExplorerTree tree={tree} source={dragSource} externalTarget={externalTarget === ''}>
          {listingStatus('', 0)}
          {rows.map((row, index) => {
            const isOpen = row.dir && open.has(row.path)
            return (
              <ExplorerRow
                key={row.path}
                row={row}
                open={isOpen}
                current={row.path === active}
                selected={row.path === selected?.path}
                tabStop={row.path === tabStop?.path}
                 busy={transfer !== null || action !== null}
                 source={dragSource}
                 externalTarget={row.dir && row.path === externalTarget}
                buttons={buttons.current}
                onExpand={expand}
                onFocus={setCursor}
                onActivate={activate}
                onKeyDown={(event) => navigate(event, row, index)}
                onMenu={openMenu}
              >
                {isOpen && listingStatus(row.path, row.depth + 1)}
              </ExplorerRow>
            )
          })}
        </ExplorerTree>
      </DragDropProvider>}
      {menu && (
        <div
          ref={menuPanel}
          className="pkm-tree-menu"
          role="menu"
          aria-label={`Actions for ${fileLabelFor(menu.entry)}`}
           onBlur={(event) => {
             if (!event.currentTarget.contains(event.relatedTarget)) setMenu(null)
           }}
          onKeyDown={(event) => {
            if (event.key === 'Tab' || event.key === 'Escape') {
              if (event.key === 'Escape') event.preventDefault()
              closeMenu()
             } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
               event.preventDefault()
               const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
               const index = items.findIndex((item) => item === document.activeElement)
               const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
                 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
               items[next]?.focus()
            }
          }}
        >
           <button type="button" role="menuitem" tabIndex={-1} onClick={() => {
            closeMenu()
            setAction({ kind: 'move', entry: menu.entry })
          }}>
             <Pencil size={15} aria-hidden /> Rename
           </button>
           <button type="button" role="menuitem" tabIndex={-1} className="pkm-tree-menu-danger" onClick={() => {
             closeMenu()
             setAction({ kind: 'delete', entry: menu.entry })
           }}>
             <Trash2 size={15} aria-hidden /> Delete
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
