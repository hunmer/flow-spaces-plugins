import { test } from 'node:test';
import assert from 'node:assert/strict';
test('FFmpeg 按帧拼接并补齐空档，原声按片段对齐，混入选中的配乐', async () => {
  const { movieCommand } = await import('./ffmpeg/exports.js');
  const clips = [
    { path: '/data/clip.mp4', start: .2, duration: .9, audio: true, overlay: '/data/subtitle 1.png' },
    { path: '/data/frame.png', start: 1.3, duration: .5 },
  ];
  const command = movieCommand(320, 180, clips, '/data/bgm.wav');
  const args = command.join(' ');
  assert.equal(command[command.indexOf('-i') + 1], clips[0].path);
  assert.ok(command.includes('/data/subtitle 1.png'));
  assert.match(args, /overlay=0:0/);
  assert.match(args, /force_original_aspect_ratio=decrease,pad=320:180/);
  const crop = movieCommand(180, 320, [{ ...clips[0], crop: true }]).join(' ');
  assert.match(crop, /force_original_aspect_ratio=increase,crop=180:320:exact=1.*overlay=0:0/);
  assert.match(args, /fps=30,tpad=stop_mode=clone:stop=-1,trim=end_frame=27/);
  assert.match(args, /concat=n=4/);
  assert.match(args, /adelay=200:all=1/);
  assert.match(args, /amix=inputs=2:normalize=0,apad,atrim=duration=1.8/);
  const silent = movieCommand(320, 180, [clips[1]]).join(' ');
  assert.match(silent, / -an /);
  assert.doesNotMatch(silent, /amix|overlay/);
  assert.throws(() => movieCommand(320, 180, [{ ...clips[1], path: '/a"b' }]), /无效的媒体路径/);
});

test('真实编码按顺序执行，取消进行中和排队任务后继续下一项，历史和成片可恢复', { timeout: 20000 }, async t => {
  const { handle } = await import('./ffmpeg/exports.js');
  const { spawnSync } = await import('node:child_process');
  const fs = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { setTimeout: wait } = await import('node:timers/promises');
  if (spawnSync('ffmpeg', ['-version']).error) return t.skip('未安装 ffmpeg');
  const dir = fs.mkdtempSync(join(tmpdir(), 'ffmpeg-export-'));
  const output = join(dir, 'video-output');
  fs.mkdirSync(output);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ctx = { api: { getMiniAppDataDir: () => dir } };
  const shot = spawnSync('ffmpeg', ['-v','error','-f','lavfi','-i','color=red:s=64x48','-frames:v','1','-f','image2pipe','-c:v','png','pipe:1']);
  assert.equal(shot.status, 0);
  function enqueue(id, duration) {
    const path = 'tmp-' + id + '-0.png';
    fs.writeFileSync(join(output, path), shot.stdout);
    return handle(ctx, { operation: 'enqueue', id, boardId: 'board', title: '分镜', width: 640, height: 360,
      clips: [{ path, start: 0, duration, crop: true }] });
  }
  const read = () => handle(ctx, { operation: 'list' }).jobs;
  const first = 'first-export-id', second = 'second-export-id', third = 'third-export-id';
  enqueue(first, 300);
  enqueue(second, 1);
  enqueue(third, .5);
  assert.deepEqual(read().map(j => j.status), ['queued','queued','running']);
  assert.ok(read().every(job => !job.input));
  handle(ctx, { operation: 'cancel', id: second });
  for (let n = 0; n < 80 && !read()[2].progress; n++) await wait(50);
  const progress = read()[2].progress;
  handle(ctx, { operation: 'cancel', id: first });
  for (let n = 0; n < 100 && read()[0].status !== 'completed'; n++) await wait(50);
  assert.ok(progress > 0 && progress < 100);
  assert.deepEqual(read().map(j => j.status), ['completed','cancelled','cancelled']);
  assert.equal(read()[0].progress, 100);
  // 4:3 红色画面铺满 16:9 后，左侧不应有黑边。
  const edge = spawnSync('ffmpeg', ['-v', 'error', '-i', join(output, third + '.mp4'),
    '-vf', 'crop=8:8:0:0', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1']);
  assert.equal(edge.status, 0);
  assert.ok(edge.stdout[0] > 220);
  assert.deepEqual(fs.readdirSync(output).sort(), ['exports.json', third + '.mp4']);
  assert.deepEqual(JSON.parse(fs.readFileSync(join(output, 'exports.json'))).reverse(), read());
});

test('导出选区同步裁切视频、片段原声和独立配乐', async () => {
  const { movieCommand } = await import('./ffmpeg/exports.js');
  const args = movieCommand(320, 180, [
    { path: '/clip.mp4', start: 0, duration: 1, offset: 1.5, audio: true },
  ], '/music.wav', 5.5).join(' ');
  assert.match(args, /trim=start_frame=45:end_frame=75,setpts=PTS-STARTPTS/);
  assert.match(args, /atrim=start=1.5:duration=1,/);
  assert.match(args, /atrim=start=5.5:duration=1,/);
});


test('项目视频直读，拒绝越界和目录链接，取消与完成均保留原文件', { timeout: 20000 }, async t => {
  const { handle } = await import('./ffmpeg/exports.js');
  const { spawnSync } = await import('node:child_process');
  const fs = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { setTimeout: wait } = await import('node:timers/promises');
  const dir = fs.mkdtempSync(join(tmpdir(), '分镜 直读-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ctx = { api: { getMiniAppDataDir: () => dir } };
  const read = () => handle(ctx, { operation: 'list' });
  assert.equal(read().supportsProjectAssets, true);
  assert.equal(read().supportsCrop, true);
  const path = 'storyboards/board/assets/video-01.mp4';
  const file = join(dir, path);
  const enqueue = (id, src, boardId = 'board') => handle(ctx, { operation: 'enqueue', id, boardId,
    width: 160, height: 120, clips: [{ video: true, path: src, start: 0, duration: .4 }] });
  for (const bad of [path, 'storyboards/board/assets/../video-01.mp4', 'storyboards/other/assets/video-01.mp4', file]) {
    assert.throws(() => enqueue('invalid-project', bad));
  }
  fs.mkdirSync(join(dir, 'storyboards/board/assets'), { recursive: true });
  if (spawnSync('ffmpeg', ['-version']).error) return t.skip('未安装 ffmpeg');
  const result = spawnSync('ffmpeg', ['-v','error','-f','lavfi','-i','color=blue:s=160x120','-t','0.6',file]);
  assert.equal(result.status, 0, String(result.stderr));
  const original = fs.readFileSync(file);
  fs.symlinkSync(join(dir, 'storyboards/board'), join(dir, 'storyboards/link'), 'junction');
  assert.throws(() => enqueue('linked-project', path.replace('/board/', '/link/'), 'link'), /链接/);
  enqueue('direct-export-01', path);
  enqueue('direct-export-02', path);
  handle(ctx, { operation: 'cancel', id: 'direct-export-02' });
  for (let i = 0; i < 150 && read().jobs[1].status === 'running'; i++) await wait(50);
  assert.deepEqual(read().jobs.map(j => j.status), ['cancelled', 'completed']);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.deepEqual(fs.readdirSync(join(dir, 'video-output')).sort(), ['direct-export-01.mp4', 'exports.json']);
});
