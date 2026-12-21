export function endpoint(action: string, params: Record<string, string>) {
  return `/api/${action}?${new URLSearchParams(params)}`
}

export async function checked(response: Response) {
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: unknown } | null
    throw new Error(typeof body?.error === 'string' ? body.error
      : response.status === 413 ? 'The file exceeds PKM’s size limit.' : `Request failed (${response.status}).`)
  }
  return response
}

export async function post(action: string, data: object) {
  await checked(await fetch(`/api/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-PKM': '1' },
    body: JSON.stringify(data),
  }))
}

export function message(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.'
}
