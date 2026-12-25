import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickWeighted, runMacros, testCondition, AI_MACROS, type MacroContext } from '../src/macros.js';

const ctx = (over: Partial<MacroContext> = {}): MacroContext => ({
  char: 'Mira',
  user: 'James',
  vars: new Map(),
  globals: new Map(),
  random: () => 0,
  now: new Date('2026-12-25T15:04:00Z'),
  timeZone: 'America/Chicago',
  ...over,
});

test('names, dates and comments', () => {
  assert.equal(runMacros('{{char}} meets {{user}}.{{// hidden}}', ctx()), 'Mira meets James.');
  assert.equal(runMacros('{{isodate}} {{isotime}} {{weekday}}', ctx()), '2026-12-25 09:04 Friday');
  assert.equal(runMacros('{{date}}', ctx()), 'December 25, 2026');
  assert.equal(runMacros('a{{newline}}b', ctx()), 'a\nb');
  assert.equal(runMacros('{{unknown thing}} stays', ctx()), '{{unknown thing}} stays');
  assert.equal(runMacros('no macros', ctx()), 'no macros');
  assert.equal(runMacros('broken {{char', ctx()), 'broken {{char');
});

test('random, pick and dice', () => {
  assert.equal(runMacros('{{random::red::green::blue}}', ctx({ random: () => 0.5 })), 'green');
  assert.equal(runMacros('{{random:red, green, blue}}', ctx({ random: () => 0.99 })), 'blue');
  const a = runMacros('{{pick::north::south::east::west}}', ctx({ seed: 'chat-1', random: Math.random }));
  for (let i = 0; i < 5; i++) assert.equal(runMacros('{{pick::north::south::east::west}}', ctx({ seed: 'chat-1', random: Math.random })), a);
  assert.equal(runMacros('{{roll:2d6+1}}', ctx({ random: () => 0 })), '3');
  assert.equal(runMacros('{{roll::d20}}', ctx({ random: () => 0.999 })), '20');
  assert.equal(runMacros('{{roll:20}}', ctx({ random: () => 0.999 })), '20');
  assert.equal(runMacros('{{roll:banana}}', ctx()), '{{roll:banana}}');
});

test('variables, in this chat and everywhere', () => {
  const c = ctx();
  assert.equal(runMacros('{{setvar::hp::10}}{{addvar::hp::-3}}{{incvar::hp}}HP {{getvar::hp}}', c), 'HP 8');
  assert.equal(c.vars.get('hp'), '8');
  assert.equal(runMacros('{{setvar::log::a}}{{addvar::log::b}}{{getvar::log}}', c), 'ab');
  assert.equal(runMacros('{{incglobalvar::visits}}{{incglobalvar::visits}}{{getglobalvar::visits}}', c), '2');
  assert.equal(c.globals.get('visits'), '2');
  // A value can come from another macro.
  assert.equal(runMacros('{{setvar::d::{{roll:1d6}}}}{{getvar::d}}', ctx({ random: () => 0.999 })), '6');
});

test('conditions', () => {
  assert.equal(testCondition('3 < 10'), true);
  assert.equal(testCondition('apple == Apple'), true);
  assert.equal(testCondition('the castle contains cast'), true);
  assert.equal(testCondition('0'), false);
  assert.equal(testCondition(''), false);
  assert.equal(testCondition('yes'), true);
  const c = ctx();
  c.vars.set('hp', '3');
  assert.equal(runMacros('{{if::{{getvar::hp}} < 5}}hurt{{else}}fine{{/if}}!', c), 'hurt!');
  c.vars.set('hp', '9');
  assert.equal(runMacros('{{if::{{getvar::hp}} < 5}}hurt{{else}}fine{{/if}}!', c), 'fine!');
  // Nested, and the branch not taken does nothing.
  assert.equal(runMacros('{{if::1}}{{if::0}}x{{else}}{{setvar::seen::y}}y{{/if}}{{else}}{{setvar::bad::1}}{{/if}}', c), 'y');
  assert.equal(c.vars.get('seen'), 'y');
  assert.equal(c.vars.has('bad'), false);
  // Set first, then compare.
  assert.equal(runMacros('{{setvar::m::calm}}{{if::{{getvar::m}} == calm}}ok{{/if}}', ctx()), 'ok');
});

test('generators, weighted, nested', () => {
  const generators = new Map([
    ['weather', [{ text: 'rain', weight: 1 }, { text: 'sun', weight: 3 }]],
    ['scene', [{ text: '{{gen::weather}} over the hills', weight: 1 }]],
  ]);
  assert.equal(runMacros('{{gen::Weather}}', ctx({ generators, random: () => 0.1 })), 'rain');
  assert.equal(runMacros('{{gen::Weather}}', ctx({ generators, random: () => 0.5 })), 'sun');
  const rolled: { name: string; result: string }[] = [];
  assert.equal(runMacros('{{gen::scene}}', ctx({ generators, rolled, random: () => 0.9 })), 'sun over the hills');
  assert.deepEqual(rolled.map((r) => r.name), ['weather', 'scene']);
  assert.equal(runMacros('{{gen::nothing}}', ctx({ generators })), '{{gen::nothing}}');
  assert.equal(pickWeighted([{ text: 'a', weight: 0 }]), null);
  // A generator that uses itself stops after a few levels.
  const loop = new Map([['loop', [{ text: 'x{{gen::loop}}', weight: 1 }]]]);
  assert.ok(runMacros('{{gen::loop}}', ctx({ generators: loop })).length < 100);
});

test('only some macros for the AI', () => {
  const generators = new Map([['weather', [{ text: 'fog', weight: 1 }]]]);
  const c = ctx({ generators, only: AI_MACROS });
  assert.equal(runMacros('It is {{gen::weather}}. {{setvar::x::1}}{{user}}', c), 'It is fog. {{setvar::x::1}}{{user}}');
  assert.equal(c.vars.size, 0);
});
