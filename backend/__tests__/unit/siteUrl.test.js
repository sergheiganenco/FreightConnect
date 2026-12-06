const { siteUrl } = require('../../utils/siteUrl');

describe('siteUrl', () => {
  const saved = { f: process.env.FRONTEND_URL, r: process.env.RENDER_EXTERNAL_URL };
  afterEach(() => {
    for (const [k, v] of [['FRONTEND_URL', saved.f], ['RENDER_EXTERNAL_URL', saved.r]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  test('FRONTEND_URL wins, trailing slash stripped', () => {
    process.env.FRONTEND_URL = 'https://mine.example.com/';
    process.env.RENDER_EXTERNAL_URL = 'https://x.onrender.com';
    expect(siteUrl()).toBe('https://mine.example.com');
  });
  test('RENDER_EXTERNAL_URL used when FRONTEND_URL unset', () => {
    delete process.env.FRONTEND_URL;
    process.env.RENDER_EXTERNAL_URL = 'https://x.onrender.com';
    expect(siteUrl()).toBe('https://x.onrender.com');
  });
  test('localhost when neither is set', () => {
    delete process.env.FRONTEND_URL;
    delete process.env.RENDER_EXTERNAL_URL;
    expect(siteUrl()).toBe('http://localhost:3000');
  });
});
