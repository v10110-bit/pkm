import { CornerDownLeft, FileSearch, Search, X } from 'lucide-react'
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { checked, endpoint, message } from './api'
import { Dialog } from './Dialog'
import { basename, dirname, FileIcon, fileLabel } from './files'
import '../explorer.css'

type Mode = 'name' | 'text'
type Result = { path: string; line?: number; text?: string }
type ResponseState = { query: string; mode: Mode; results: Result[]; error?: string }

export function QuickSearch({ onOpen, onClose }: {
  onOpen: (path: string) => void
  onClose: () => void
}) {
  const id = useId()
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [mode, setMode] = useState<Mode>('name')
  const [index, setIndex] = useState(0)
  const [response, setResponse] = useState<ResponseState>()
  const q = query.trim()
  const matching = q && response?.query === q && response.mode === mode ? response : undefined
  const results = matching?.results
  const active = results?.[index]

  useEffect(() => {
    if (!q) return
    const request = new AbortController()
    const timer = window.setTimeout(async () => {
      try {
        const result = await checked(await fetch(endpoint('search', { q, mode }), { signal: request.signal }))
        const results: Result[] = await result.json()
        if (!request.signal.aborted) setResponse({ query: q, mode, results })
      } catch (error) {
        if (!request.signal.aborted) setResponse({ query: q, mode, results: [], error: message(error) })
      }
    }, 170)
    return () => {
      window.clearTimeout(timer)
      request.abort()
    }
  }, [q, mode])

  useEffect(() => {
    if (active) list.current?.children[index]?.scrollIntoView({ block: 'nearest' })
  }, [active, index])

  function choose(path: string) {
    onOpen(path)
    onClose()
  }

  function navigate(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || !results?.length) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const direction = event.key === 'ArrowDown' ? 1 : -1
      setIndex((previous) => (previous + direction + results.length) % results.length)
    } else if (event.key === 'Enter' && active) {
      event.preventDefault()
      choose(active.path)
    }
  }

  function changeMode(next: Mode) {
    if (next !== mode) {
      setMode(next)
      setResponse(undefined)
      setIndex(0)
    }
    input.current?.focus()
  }

  return (
    <Dialog labelledBy={`${id}-title`} onClose={onClose} className="pkm-switcher">
      <header className="pkm-dialog-header">
        <h2 id={`${id}-title`}>Quick switcher</h2>
        <button type="button" className="pkm-icon-button" aria-label="Close quick switcher" onClick={onClose}>
          <X size={17} aria-hidden />
        </button>
      </header>
      <div className="pkm-search-input">
        <Search size={18} aria-hidden />
        <input
          ref={input}
          data-initial-focus
          role="combobox"
          aria-label={mode === 'name' ? 'Search filenames' : 'Search file contents'}
          aria-controls={`${id}-results`}
          aria-expanded={Boolean(results?.length)}
          aria-activedescendant={active ? `${id}-result-${index}` : undefined}
          aria-autocomplete="list"
          placeholder={mode === 'name' ? 'Search filenames…' : 'Search file contents…'}
          autoComplete="off"
          value={query}
          onKeyDown={navigate}
          onChange={(event) => {
            const value = event.currentTarget.value
            setQuery(value)
            if (value.trim() !== q) {
              setResponse(undefined)
              setIndex(0)
            }
          }}
        />
      </div>
      <div className="pkm-search-controls">
        <div className="pkm-search-modes" role="group" aria-label="Search mode">
          <button type="button" aria-pressed={mode === 'name'} onClick={() => changeMode('name')}>Filename</button>
          <button type="button" aria-pressed={mode === 'text'} onClick={() => changeMode('text')}>Text</button>
        </div>
        <span role="status">{results && !matching?.error ? `${results.length} ${results.length === 1 ? 'result' : 'results'}` : ''}</span>
      </div>
      <div className="pkm-search-body">
        <div ref={list} id={`${id}-results`} role="listbox" aria-label="Search results" hidden={!results?.length}>
          {results?.map(({ path, line, text }, position) => (
            <div
              key={position}
              id={`${id}-result-${position}`}
              className="pkm-search-result"
              role="option"
              aria-selected={position === index}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(path)}
            >
              <FileIcon path={path} />
              <div className="pkm-search-result-content">
                <span className="pkm-search-result-name" aria-label={fileLabel(path)}>{basename(path)}</span>
                <span className="pkm-search-result-path">{dirname(path) || 'Workspace'}{line !== undefined && ` · Line ${line}`}</span>
                {text && <span className="pkm-search-result-context">{text.trim()}</span>}
              </div>
              {position === index && <CornerDownLeft size={14} className="pkm-search-enter" aria-hidden />}
            </div>
          ))}
        </div>
        {!results?.length && (
          <div className="pkm-search-empty" role={matching?.error ? 'alert' : 'status'}>
            <FileSearch size={23} strokeWidth={1.5} aria-hidden />
            {matching?.error ?? (!q ? 'Type to find a file.' : matching ? 'No matching files.' : 'Searching…')}
          </div>
        )}
      </div>
      <footer className="pkm-search-footer">
        <span><kbd>↑</kbd> <kbd>↓</kbd> Navigate</span>
        <span><kbd>↵</kbd> Open</span>
        <span><kbd>Esc</kbd> Close</span>
      </footer>
    </Dialog>
  )
}
