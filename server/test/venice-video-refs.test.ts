import { test } from 'node:test';
import assert from 'node:assert/strict';
import { veniceVideos } from '../src/videoServices.js';

// The real Venice video client: reference-to-video models are listed (marked with how many
// pictures to send), and the pictures go in reference_image_urls.
test('Venice: reference-to-video models are listed, and pictures go in reference_image_urls', async () => {
  const real = globalThis.fetch;
  const sent: { url: string; body: any }[] = [];
  const spec = (model_type: string, extra = {}) => ({
    model_spec: { name: 'M', constraints: { model_type, durations: ['5s'], aspect_ratios: ['9:16'], resolutions: ['720p'], audio: true, ...extra } },
  });
  globalThis.fetch = (async (url: string, init: any) => {
    if (String(url).includes('/models')) {
      return new Response(
        JSON.stringify({
          data: [
            { id: 'seedance-2-0-text-to-video', ...spec('text-to-video') },
            { id: 'seedance-2-0-reference-to-video-basic', ...spec('video') },
            { id: 'seedance-2-5-edit-video', ...spec('video') },
            { id: 'wan-2-7-image-to-video', ...spec('image-to-video') },
          ],
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    }
    sent.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ queue_id: 'q1' }), { headers: { 'content-type': 'application/json' } });
  }) as any;
  try {
    const list = await veniceVideos.list('key-for-refs-test');
    assert.deepEqual(
      list.map((m) => [m.id, m.kind, m.refs ?? null]).sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
      [
        ['seedance-2-0-reference-to-video-basic', 'text', 6],
        ['seedance-2-0-text-to-video', 'text', null],
        ['wan-2-7-image-to-video', 'image', null],
      ],
    );
    const ref = list.find((m) => m.refs)!;
    const png = { data: Buffer.from('png-bytes'), mime: 'image/png' };
    await veniceVideos.start('k', ref, { prompt: 'Reference pictures:\n- <Image 1>: Mira\n\nShe waves.', duration: 5, shape: 'portrait', audio: true, refs: [png, png] });
    const body = sent.at(-1)!.body;
    assert.match(sent.at(-1)!.url, /\/video\/queue$/);
    assert.equal(body.model, 'seedance-2-0-reference-to-video-basic');
    assert.deepEqual(body.reference_image_urls, [`data:image/png;base64,${png.data.toString('base64')}`, `data:image/png;base64,${png.data.toString('base64')}`]);
    assert.equal(body.image_url, undefined);
    assert.match(body.prompt, /^Reference pictures:/);
    // A plain video sends no references.
    await veniceVideos.start('k', list.find((m) => m.id === 'seedance-2-0-text-to-video')!, { prompt: 'x', duration: 5, shape: 'portrait', audio: true });
    assert.equal(sent.at(-1)!.body.reference_image_urls, undefined);
  } finally {
    globalThis.fetch = real;
  }
});
