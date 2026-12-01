/** pako 1.x ships with pdf-lib (no bundled types). Only what pdfRecover.ts uses. */
declare module 'pako' {
  const pako: {
    deflate(data: Uint8Array): Uint8Array;
    Inflate: new (opts?: { raw?: boolean }) => unknown;
  };
  export default pako;
}
