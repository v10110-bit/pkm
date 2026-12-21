import { File, FileText, Image, Network, PenTool, Sheet } from 'lucide-react'

export const createKinds = [
  { label: 'Markdown', suffix: '.md', Icon: FileText, tone: 'note' },
  { label: 'Mermaid', suffix: '.mmd', Icon: Network, tone: 'diagram' },
  { label: 'Excalidraw', suffix: '.excalidraw', Icon: PenTool, tone: 'drawing' },
] as const

const knownTypes = [
  ...createKinds,
  { label: 'Mermaid', suffix: '.mermaid', Icon: Network, tone: 'diagram' },
  { label: 'PDF', suffix: '.pdf', Icon: Sheet, tone: 'pdf' },
  ...[
    ['.png', 'PNG'], ['.jpg', 'JPEG'], ['.jpeg', 'JPEG'],
    ['.gif', 'GIF'], ['.webp', 'WebP'],
  ].map(([suffix, label]) => ({ label: `${label} image`, suffix, Icon: Image, tone: 'image' })),
]

export function basename(path: string) {
  return path.slice(path.lastIndexOf('/') + 1)
}

export function dirname(path: string) {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')))
}

export function parents(path: string) {
  const dirs = path.split('/')
  dirs.pop()
  return dirs.map((_, index) => dirs.slice(0, index + 1).join('/'))
}

function kind(path: string) {
  const name = basename(path).toLowerCase()
  return knownTypes.find(({ suffix }) => name.length > suffix.length && name.endsWith(suffix))
}

export const uploadExtensions = knownTypes.map(({ suffix }) => suffix).join(',')

export function isUploadable(path: string) {
  return kind(path) !== undefined
}

export function displayName(path: string) {
  const name = basename(path)
  const type = kind(path)
  return type ? name.slice(0, -type.suffix.length) : name
}

export function fileLabel(path: string) {
  return `${displayName(path)}, ${kind(path)?.label ?? 'file'} (${basename(path)})`
}

export function typedPath(path: string, type: (typeof createKinds)[number]) {
  return kind(path)?.label === type.label ? path : path + type.suffix
}

export function FileIcon({ path }: { path: string }) {
  const { Icon, tone } = kind(path) ?? { Icon: File, tone: 'generic' }
  return <Icon size={16} strokeWidth={1.75} className={`pkm-file-icon pkm-file-icon--${tone}`} aria-hidden />
}
