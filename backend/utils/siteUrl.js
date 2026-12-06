// Public site address used for links in emails and payment return URLs.
// Read at call time so tests can change env.
const strip = (u) => String(u).replace(/\/+$/, '');

// The address the operator (or Render) gave us, or '' when neither is set.
function configuredSiteUrl() {
  const u = process.env.FRONTEND_URL || process.env.RENDER_EXTERNAL_URL;
  return u ? strip(u) : '';
}

function siteUrl() {
  return configuredSiteUrl() || 'http://localhost:3000';
}

module.exports = { siteUrl, configuredSiteUrl };
