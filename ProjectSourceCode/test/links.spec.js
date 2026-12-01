// Unit tests for safeLinkUrl (src/lib/validators.js), which cleans the
// project URLs people put on their profile. No HTTP, no database.

const { expect } = require('chai');
const { safeLinkUrl } = require('../src/lib/validators');

describe('Project link cleaning', () => {
  it('keeps normal http and https links', () => {
    expect(safeLinkUrl('https://github.com/me/app')).to.equal('https://github.com/me/app');
    expect(safeLinkUrl('  http://example.com/demo  ')).to.equal('http://example.com/demo');
  });

  it('adds https:// when the scheme is left off', () => {
    expect(safeLinkUrl('github.com/me/app')).to.equal('https://github.com/me/app');
  });

  it('drops links that could run code or are not web pages', () => {
    expect(safeLinkUrl('javascript:alert(1)')).to.equal('');
    expect(safeLinkUrl('JavaScript:alert(1)')).to.equal('');
    expect(safeLinkUrl('data:text/html,<script>alert(1)</script>')).to.equal('');
    expect(safeLinkUrl('ftp://example.com/file')).to.equal('');
  });

  it('returns an empty string for blank or broken input', () => {
    expect(safeLinkUrl('')).to.equal('');
    expect(safeLinkUrl(undefined)).to.equal('');
    expect(safeLinkUrl('https://')).to.equal('');
  });
});
