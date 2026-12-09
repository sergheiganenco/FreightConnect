/** Display names only the platform may use: nobody may pose as support in chat. */
const isReservedName = (name) => typeof name === 'string' && name.toLowerCase().replace(/\s+/g, '') === 'freightconnectsupport';
module.exports = { isReservedName };
