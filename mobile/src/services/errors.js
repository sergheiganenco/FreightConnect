// The server's own message when it sent one (403 "Carriers only", validation errors), else a plain fallback.
export const errMsg = (e, fallback) => e?.response?.data?.error || e?.response?.data?.errors?.[0]?.msg || fallback;
