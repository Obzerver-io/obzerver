// The demo ingests in-process; gzip bodies never reach it.
export const createGunzip = () => { throw new Error('gzip is not available in the demo'); };
export const gunzipSync = createGunzip;
export default { createGunzip, gunzipSync };
