// Only the Android app sends requests another way; everywhere else serverFetch is fetch.
export async function serverFetch(address, init) {
  return fetch(address, init);
}
