import { test, expect } from 'bun:test';
import { encodeAddress, type SignedEvent } from '@soytec/protocol';
import { directoryPage } from '@soytec/runtime/multiplayer/directory';
import { matchesGallery } from '@soytec/protocol/topics';
import { openRoomFor, roomPath, verifiedRoomEntry } from './playing-now';

test('a public entry opens only its verified address, provider and opted-in game', () => {
  const pubkey = 'a'.repeat(64),
    provider = 'b'.repeat(64);
  const napplet = encodeAddress({ kind: 35129, pubkey, identifier: 'game' });
  const entry = {
    version: 1 as const,
    provider,
    napplet,
    protocol: 'v1',
    room: crypto.randomUUID(),
  };
  const event = {
    kind: 35129,
    pubkey,
    tags: [
      ['d', 'game'],
      ['z', 'game'],
      ['i', 'napplet:game/join'],
    ],
  } as SignedEvent;
  const url = 'https://example.test' + roomPath(entry);
  expect(verifiedRoomEntry(url, event, provider)).toEqual(entry);
  expect(verifiedRoomEntry(url, { ...event, pubkey: provider }, provider)).toBeUndefined();
  expect(verifiedRoomEntry(url, event, pubkey)).toBeUndefined();
  expect(
    verifiedRoomEntry(url, { ...event, tags: event.tags.slice(0, 2) }, provider),
  ).toBeUndefined();
});

test('gamegrid includes archetype-only and tag-only games without changing gallery topic filters', () => {
  const item = {
    title: 'Boost Ball',
    creator: 'Player',
    description: '',
    topics: ['sport'],
    archetypes: ['game'],
  };
  const search = { q: '', tag: '', gamesOnly: true };
  expect(matchesGallery(item, search)).toBe(true);
  expect(matchesGallery({ ...item, archetypes: [], topics: ['game'] }, search)).toBe(true);
  expect(matchesGallery({ ...item, archetypes: [] }, search)).toBe(false);
  expect(matchesGallery(item, { tag: 'game', q: '' })).toBe(false);
});

test('a card offers only a live joinable room of the exact publication, independent of relay hints', () => {
  const address = { kind: 35129 as const, pubkey: 'a'.repeat(64), identifier: 'game' };
  const row = {
    title: 'Open lobby',
    phase: 'lobby' as const,
    accepting: true,
    players: 2,
    capacity: 6,
    expiresAt: 1000,
    badges: [],
    entry: {
      version: 1 as const,
      provider: 'b'.repeat(64),
      napplet: encodeAddress(address),
      protocol: 'game-v2',
      room: crypto.randomUUID(),
    },
  };
  const hints = encodeAddress(address, ['wss://relay.example']);
  const closed = [
    { ...row, players: 6 },
    { ...row, accepting: false },
    { ...row, expiresAt: 999 },
  ];
  expect(openRoomFor(closed, hints, 999)).toBeUndefined();
  expect(openRoomFor([...closed, row], hints, 999)).toEqual(row);
  expect(openRoomFor([row], hints, 1000)).toBeUndefined();
  expect(
    openRoomFor([row], encodeAddress({ ...address, pubkey: 'c'.repeat(64) }), 999),
  ).toBeUndefined();
  expect(roomPath(openRoomFor([row], hints, 999)!.entry)).toContain('room=' + row.entry.room);
});

test('card join parses directory entries across protocols, capacity and expiry', () => {
  const now = 50;
  const pubkey = '1'.repeat(64);
  const provider = '2'.repeat(64);
  const napplet = encodeAddress({ kind: 35129, pubkey, identifier: 'race' });
  const game = {
    kind: 35129,
    pubkey,
    tags: [
      ['d', 'race'],
      ['z', 'game'],
      ['i', 'napplet:game/join'],
    ],
  } as SignedEvent;
  const oldRoom = crypto.randomUUID();
  const currentRoom = crypto.randomUUID();
  const parsed = directoryPage.parse({
    rooms: [
      {
        title: 'Racing',
        phase: 'lobby',
        accepting: false,
        players: 1,
        capacity: 2,
        expiresAt: now + 60_000,
        badges: [],
        entry: { version: 1, provider, napplet, protocol: 'v1', room: oldRoom },
      },
      {
        title: 'Racing',
        phase: 'lobby',
        accepting: true,
        players: 1,
        capacity: 2,
        expiresAt: now + 60_000,
        badges: [],
        entry: { version: 1, provider, napplet, protocol: 'v2', room: currentRoom },
      },
    ],
    next: null,
  });
  const open = openRoomFor(parsed.rooms, napplet, now);
  expect(open).toBeDefined();
  const link = roomPath(open!.entry);
  const ref = verifiedRoomEntry('https://shell.example' + link, game, provider);
  expect(ref?.protocol).toBe('v2');
  expect(ref?.room).toBe(currentRoom);

  const full = parsed.rooms.map((r) => (r.entry.room === currentRoom ? { ...r, players: 2 } : r));
  expect(openRoomFor(full, napplet, now)).toBeUndefined();
  expect(openRoomFor(parsed.rooms, napplet, now + 60_001)).toBeUndefined();
});
