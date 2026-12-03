// localStorage access that never throws: storage can be unavailable (private
// mode, blocked site data), and persistence is a convenience only.

export function lsGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function lsSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // storage unavailable; the value lives only for this session
  }
}
