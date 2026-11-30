/** Vite's `?raw` import, for tests that read a doc as text. The shared package has no Node types. */
declare module "*?raw" {
  const text: string;
  export default text;
}
