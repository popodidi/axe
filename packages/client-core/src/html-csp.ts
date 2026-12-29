/**
 * What a stored HTML page may load, in every client: styles, pictures, fonts
 * and media from the web, and no script but the client's own (`nonce`), if it
 * has any. No request of its own, no frame and no form.
 */
export const frameCsp = (nonce?: string) =>
  `default-src 'none'; img-src data: http: https:; style-src 'unsafe-inline' data: http: https:; font-src data: http: https:; media-src data: http: https:; form-action 'none'; script-src ${nonce ? `'nonce-${nonce}'` : "'none'"}`;
