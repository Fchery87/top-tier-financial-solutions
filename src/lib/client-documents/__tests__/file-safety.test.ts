import { describe, expect, it } from 'vitest';
import { contentMatchesDeclaredType, isInlineViewable, servedContentType } from '@/lib/client-documents/file-safety';

const bytes = (...values: number[]) => new Uint8Array(values);
const text = (value: string) => new TextEncoder().encode(value);

describe('isInlineViewable / servedContentType', () => {
  it.each(['application/pdf', 'image/jpeg', 'image/png'])('lets %s open inline under its own type', (type) => {
    expect(isInlineViewable(type)).toBe(true);
    expect(servedContentType(type)).toBe(type);
  });

  it.each(['text/html', 'image/svg+xml', 'text/plain', 'image/gif', 'application/msword', '', null, undefined])(
    'serves %s as a neutral download',
    (type) => {
      expect(isInlineViewable(type)).toBe(false);
      expect(servedContentType(type)).toBe('application/octet-stream');
    },
  );
});

describe('contentMatchesDeclaredType', () => {
  it('accepts real PDF, JPEG, PNG, GIF, Word and text files', () => {
    expect(contentMatchesDeclaredType(text('%PDF-1.7\n...'), 'application/pdf')).toBe(true);
    expect(contentMatchesDeclaredType(text('\n\n%PDF-1.4'), 'application/pdf')).toBe(true);
    expect(contentMatchesDeclaredType(bytes(0xff, 0xd8, 0xff, 0xe0, 0x00), 'image/jpeg')).toBe(true);
    expect(contentMatchesDeclaredType(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00), 'image/png')).toBe(true);
    expect(contentMatchesDeclaredType(text('GIF89a....'), 'image/gif')).toBe(true);
    expect(contentMatchesDeclaredType(bytes(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1), 'application/msword')).toBe(true);
    expect(contentMatchesDeclaredType(bytes(0x50, 0x4b, 0x03, 0x04, 0x14), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')).toBe(true);
    expect(contentMatchesDeclaredType(text('Account 1234 was paid in full.'), 'text/plain')).toBe(true);
  });

  it('refuses a page declared as a PDF or an image', () => {
    const page = text('<html><body><form action="https://evil.example">');
    expect(contentMatchesDeclaredType(page, 'application/pdf')).toBe(false);
    expect(contentMatchesDeclaredType(page, 'image/jpeg')).toBe(false);
    expect(contentMatchesDeclaredType(page, 'image/png')).toBe(false);
  });

  it('refuses markup declared as plain text', () => {
    expect(contentMatchesDeclaredType(text('  <!DOCTYPE html><html>'), 'text/plain')).toBe(false);
    expect(contentMatchesDeclaredType(text('﻿<script>alert(1)</script>'), 'text/plain')).toBe(false);
    expect(contentMatchesDeclaredType(text('<svg onload=alert(1)>'), 'text/plain')).toBe(false);
  });

  it('refuses an empty file and any type with no known signature', () => {
    expect(contentMatchesDeclaredType(new Uint8Array(), 'application/pdf')).toBe(false);
    expect(contentMatchesDeclaredType(text('<html>'), 'text/html')).toBe(false);
  });
});
