import { describe, expect, it } from 'vitest';
import { previewSandboxFor } from './previewSandbox';

const FULL = 'allow-scripts allow-same-origin allow-forms allow-popups allow-modals';
const ISOLATED = 'allow-scripts allow-forms allow-popups allow-modals';
const APP = 'http://127.0.0.1:4881';

describe('previewSandboxFor', () => {
  it('returns the empty sandbox for invalid or relative URLs', () => {
    expect(previewSandboxFor('', APP)).toBe('');
    expect(previewSandboxFor('not a url', APP)).toBe('');
    expect(previewSandboxFor('/relative/path', APP)).toBe('');
    expect(previewSandboxFor('//example.com/x', APP)).toBe('');
  });

  it('returns the empty sandbox for non-http schemes', () => {
    expect(previewSandboxFor('javascript:alert(1)', APP)).toBe('');
    expect(previewSandboxFor('file:///C:/x.html', APP)).toBe('');
    expect(previewSandboxFor('data:text/html,hi', APP)).toBe('');
    expect(previewSandboxFor('ws://127.0.0.1:4881/', APP)).toBe('');
  });

  it('drops allow-same-origin for the app origin itself', () => {
    expect(previewSandboxFor('http://127.0.0.1:4881/', APP)).toBe(ISOLATED);
    expect(previewSandboxFor('http://127.0.0.1:4881/some/page?x=1', APP)).toBe(ISOLATED);
  });

  it('treats localhost, 127.0.0.1 and [::1] as the same host on the same port', () => {
    expect(previewSandboxFor('http://localhost:4881/', APP)).toBe(ISOLATED);
    expect(previewSandboxFor('http://[::1]:4881/', APP)).toBe(ISOLATED);
    expect(previewSandboxFor('http://localhost:4881/', 'http://[::1]:4881')).toBe(ISOLATED);
    expect(previewSandboxFor('http://[::1]:4881/', 'http://localhost:4881')).toBe(ISOLATED);
  });

  it('keeps the full sandbox for loopback hosts on a different port', () => {
    expect(previewSandboxFor('http://localhost:5173/', APP)).toBe(FULL);
    expect(previewSandboxFor('http://127.0.0.1:4578/', APP)).toBe(FULL);
  });

  it('keeps the full sandbox when the scheme differs', () => {
    expect(previewSandboxFor('https://127.0.0.1:4881/', APP)).toBe(FULL);
  });

  it('treats default ports as equal to the implicit port', () => {
    expect(previewSandboxFor('http://example.com/', 'http://example.com:80')).toBe(ISOLATED);
    expect(previewSandboxFor('https://example.com:443/', 'https://example.com')).toBe(ISOLATED);
    expect(previewSandboxFor('http://localhost/', 'http://127.0.0.1:80')).toBe(ISOLATED);
    expect(previewSandboxFor('https://localhost/', 'http://localhost')).toBe(FULL);
  });

  it('keeps the full sandbox for any other http(s) origin', () => {
    expect(previewSandboxFor('https://example.com/', APP)).toBe(FULL);
    expect(previewSandboxFor('http://example.com/', 'https://example.com')).toBe(FULL);
    expect(previewSandboxFor('https://example.com:8443/', 'https://example.com')).toBe(FULL);
    expect(previewSandboxFor('https://app.example.com/', 'https://example.com')).toBe(FULL);
  });

  it('keeps the full sandbox when the app origin is unusable', () => {
    expect(previewSandboxFor('http://127.0.0.1:4881/', 'null')).toBe(FULL);
    expect(previewSandboxFor('https://example.com/', '')).toBe(FULL);
  });
});
