const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { createInterface } = require('node:readline')

const validId = id => typeof id === 'string' && /^[a-zA-Z0-9-]{12,64}$/.test(id)
const end = clip => Math.round((clip.start + clip.duration) * 1000) / 1000

function movieCommand(width, height, clips, music, musicOffset = 0) {
  const inputs = [], filters = [], video = [], audio = [];
  const format = width % 2 || height % 2 ? 'yuv444p' : 'yuv420p';
  const frames = seconds => Math.round(seconds * 30);
  function input(path) {
    if (!path || /["\x00-\x1f]/.test(path) || !/^(https?:\/\/|\/|[A-Za-z]:[\\/])/i.test(path)) throw Error('无效的媒体路径');
    return inputs.push(path) - 1;
  }
  function sound(index, start, duration, offset = 0) {
    const label = '[a' + audio.length + ']';
    filters.push('[' + index + ':a:0]atrim=' + (offset ? 'start=' + offset + ':' : '') + 'duration=' + duration + ',asetpts=PTS-STARTPTS,aresample=48000,' +
      'aformat=channel_layouts=stereo,adelay=' + Math.round(start * 1000) + ':all=1' + label);
    audio.push(label);
  }
  let cursor = 0;
  for (const clip of clips) {
    const start = frames(clip.start), stop = frames(end(clip));
    if (start > cursor) {
      const gap = '[v' + video.length + ']';
      filters.push('color=c=0x07080a:s=' + width + 'x' + height + ':r=30,format=' + format + ',trim=end_frame=' + (start - cursor) + gap);
      video.push(gap);
    }
    if (stop <= start) { cursor = stop; continue; }
    const index = input(clip.path);
    const label = '[v' + video.length + ']';
    const skip = frames(clip.offset || 0);
    const size = width + ':' + height;
    const fit = clip.crop
      ? 'increase,crop=' + size + ':exact=1'
      : 'decrease,pad=' + size + ':(ow-iw)/2:(oh-ih)/2:0x07080a';
    let chain = '[' + index + ':v:0]setpts=PTS-STARTPTS,scale=' + size +
      ':force_original_aspect_ratio=' + fit + ',setsar=1,' +
      'fps=30,tpad=stop_mode=clone:stop=-1,trim=' + (skip ? 'start_frame=' + skip + ':' : '') +
      'end_frame=' + (skip + stop - start) + (skip ? ',setpts=PTS-STARTPTS' : '');
    if (clip.overlay) {
      chain += '[base' + index + '];[base' + index + '][' + input(clip.overlay) + ':v:0]overlay=0:0:format=auto';
    }
    filters.push(chain + ',format=' + format + label);
    if (clip.audio) sound(index, clip.start, clip.duration, clip.offset);
    video.push(label);
    cursor = stop;
  }
  const duration = end(clips.at(-1));
  if (music) sound(input(music), 0, duration, musicOffset);
  filters.push(video.join('') + 'concat=n=' + video.length + ':v=1:a=0,setpts=N/(30*TB)[out]');
  if (audio.length) filters.push(audio.join('') + 'amix=inputs=' + audio.length +
    ':normalize=0,apad,atrim=duration=' + duration + '[mix]');
  return ['-nostdin', '-v', 'error', '-progress', 'pipe:1', '-stats_period', '0.25',
    ...inputs.flatMap(file => ['-i', file]), '-filter_complex', filters.join(';'), '-map', '[out]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-r', '30',
    ...(audio.length ? ['-map', '[mix]', '-c:a', 'aac', '-b:a', '192k'] : ['-an']), '-movflags', '+faststart']
}

// 项目素材只读，不加入任务的临时文件清单。逐级拒绝符号链接和目录联接。
function projectAsset(root, boardId, url) {
  const match = /^storyboards\/([\w-]{1,80})\/assets\/(?:video-[\w-]+\.(?:mp4|mov|webm|m4v)|audio-[\w-]+\.(?:mp3|wav|ogg|aac|flac|m4a|opus))$/i.exec(url)
  if (!match || match[1] !== boardId) throw Error('无效的项目素材路径')
  let file = path.dirname(root)
  let stat
  for (const part of url.split('/')) {
    file = path.join(file, part)
    stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!stat || stat.isSymbolicLink()) throw Error('项目素材不存在或为链接 · ' + path.basename(url))
  }
  if (!stat.isFile()) throw Error('无效的项目素材文件')
  return file
}

function plan(root, args, api) {
  const { id, width, height, clips, music, musicOffset = 0, boardId, title } = args
  if (!validId(id) || !boardId || !Array.isArray(clips) || !clips.length ||
      ![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 8192)) throw Error('无效的导出参数')
  if (!Number.isFinite(musicOffset) || musicOffset < 0) throw Error('无效的配乐起点')
  const files = new Set(), assets = new Map()
  function source(url) {
    if (typeof url !== 'string') throw Error('无效的素材')
    if (/^https?:\/\//i.test(url)) return new URL(url).href
    if (url.startsWith('/static/uploads/')) return api.resolveInputPath(url)
    if (url.startsWith('storyboards/')) {
      if (!assets.has(url)) assets.set(url, projectAsset(root, boardId, url))
      return assets.get(url)
    }
    if (!url.startsWith('tmp-' + id + '-') || !/^tmp-[a-zA-Z0-9-]+\.(png|media)$/.test(url)) throw Error('无效的暂存文件')
    const file = path.join(root, url)
    if (fs.lstatSync(file).isSymbolicLink()) throw Error('无效的暂存文件')
    files.add(file)
    return file
  }
  let cursor = 0
  const segments = clips.map(clip => {
    const { start, duration, offset = 0 } = clip
    if (!Number.isFinite(offset) || offset < 0) throw Error('无效的素材起点')
    if (!Number.isFinite(start) || !Number.isFinite(duration) || duration < 0.001 || start < cursor) throw Error('无效的片段时间')
    cursor = end(clip)
    return { start, duration, offset, path: source(clip.path), video: !!clip.video, crop: clip.crop === true, overlay: clip.overlay && source(clip.overlay) }
  })
  if (Math.round(cursor * 30) < 1) throw Error('请至少选择一帧')
  const track = music && source(music)
  return { id, boardId, title: String(title), width, height, duration: cursor, createdAt: Date.now(),
    status: 'queued', progress: 0, input: { segments, track, musicOffset, files: [...files] } }
}

function createQueue(root, config) {
  fs.mkdirSync(root, { recursive: true })
  const database = path.join(root, 'exports.json')
  const jobs = fs.existsSync(database) ? JSON.parse(fs.readFileSync(database, 'utf8')) : []
  if (!Array.isArray(jobs) || jobs.some(job => !validId(job.id))) throw Error('无效的导出记录')
  const ffmpeg = config.ffmpegPath || 'ffmpeg'
  const ffprobe = config.ffprobePath || (config.ffmpegPath
    ? path.join(path.dirname(ffmpeg), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe') : 'ffprobe')
  let active, child
  function save() {
    fs.writeFileSync(database + '.tmp', JSON.stringify(jobs))
    fs.renameSync(database + '.tmp', database)
  }
  function finish(job, status, message) {
    job.status = status
    job.finishedAt = Date.now()
    if (message) job.error = message
    if (status === 'completed') {
      job.progress = 100
      job.file = 'video-output/' + job.id + '.mp4'
    } else fs.rmSync(path.join(root, job.id + '.mp4'), { force: true })
    for (const file of job.input.files) {
      if (path.dirname(file) === root && path.basename(file).startsWith('tmp-' + job.id + '-')) fs.rmSync(file, { force: true })
    }
    delete job.input
    save()
  }
  function run(bin, args, line) {
    return new Promise((resolve, reject) => {
      const proc = child = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      createInterface({ input: proc.stdout }).on('line', line)
      let error = ''
      proc.stderr.on('data', buf => { error = (error + buf).slice(-1024) })
      proc.once('error', reject)
      proc.once('close', code => {
        if (code === 0) resolve()
        else reject(Error(error.trim().replace(/https?:\/\/\S+/g, '[媒体地址]') || '编码进程已退出'))
      })
    })
  }
  async function advance() {
    if (active) return
    const job = jobs.find(j => j.status === 'queued')
    if (!job) return
    active = job
    job.status = 'running'
    save()
    try {
      const { segments, track } = job.input
      const audio = new Map()
      for (const clip of segments) {
        if (!clip.video) continue
        if (!audio.has(clip.path)) {
          let found = false
          await run(ffprobe, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=index',
            '-of', 'csv=p=0', clip.path], line => { if (line.trim()) found = true })
          if (job.status === 'cancelling') throw Error('已取消')
          audio.set(clip.path, found)
        }
        clip.audio = audio.get(clip.path)
      }
      const output = path.join(root, job.id + '.mp4')
      await run(ffmpeg, [...movieCommand(job.width, job.height, segments, track, job.input.musicOffset), '-n', output], line => {
        const value = /^out_time_us=(\d+)$/.exec(line)
        if (value) job.progress = Math.min(99, Math.floor(Number(value[1]) / 10000 / job.duration))
      })
      if (!fs.statSync(output).size) throw Error('成片为空')
      finish(job, job.status === 'cancelling' ? 'cancelled' : 'completed')
    } catch (e) {
      if (job.status === 'cancelling') finish(job, 'cancelled')
      else finish(job, 'failed', e.message)
    } finally {
      active = child = null
      void advance()
    }
  }
  for (const job of jobs) {
    if (job.status === 'running') finish(job, 'failed', '服务重启中断了导出，请重新提交')
    if (job.status === 'cancelling') finish(job, 'cancelled')
  }
  return (args, api) => {
    const job = jobs.find(j => j.id === args.id)
    if (args.operation === 'enqueue' && !job) {
      const next = plan(root, args, api)
      if (fs.existsSync(path.join(root, next.id + '.mp4'))) throw Error('导出文件已存在')
      jobs.push(next)
      try { save() } catch (error) { jobs.pop(); throw error }
    }
    if (args.operation === 'cancel' && job) {
      if (job.status === 'queued') finish(job, 'cancelled')
      else if (job === active && job.status === 'running') {
        if (!child?.kill('SIGKILL')) throw Error('进程已结束，请刷新任务状态')
        job.status = 'cancelling'
        save()
      }
    }
    void advance()
    return { success: true, supportsRange: true, supportsCrop: true, supportsProjectAssets: true, jobs: jobs.map(({ input, ...info }) => info).reverse() }
  }
}

const queues = new Map()
exports.handle = (ctx, args) => {
  const dir = ctx.api.getMiniAppDataDir?.()
  if (!dir) throw Error('导出需要小应用上下文')
  const root = path.join(dir, 'video-output')
  if (!queues.has(root)) queues.set(root, createQueue(root, ctx.config || {}))
  return queues.get(root)(args, ctx.api)
}
exports.movieCommand = movieCommand
