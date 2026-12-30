import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { generateLessonsFromFolder } from '../../server/utils/courseGenerator.js';
import { generateCourseId, resolveRemuxCachePath } from '../../server/utils/courseHelpers.js';
import { addVideoIds } from '../../server/utils/videoIdentity.js';

// Filesystem-driven tests for the lesson generator. Each test builds a
// throwaway course folder under os.tmpdir(), runs the real readdirSync code
// path, and asserts on the resulting lesson tree. Keeps the test honest:
// regressions in the extension filter or title-strip will fail here.
let tmpDir;
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-cg-'));
});
afterEach(() => {
  delete process.env.SUBTITLE_LANGUAGE;
  delete process.env.SUBTITLE_LABEL;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const touch = (relPath) => {
  const full = path.join(tmpDir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, '');
};

describe('generateLessonsFromFolder', () => {
  it('uses the directory listing for present and missing subtitles in both layouts', async () => {
    touch('intro.mp4');
    touch('intro.srt');
    touch('Lesson/first.mp4');
    touch('Lesson/second.mp4');
    touch('Lesson/second.srt');
    const access = vi.spyOn(fs.promises, 'access');
    try {
      const lessons = await generateLessonsFromFolder(tmpDir);
      const videos = lessons.flatMap(lesson => lesson.videos);
      expect(videos.find(v => v.file === 'intro.mp4').subtitle).toBe('intro.vtt');
      expect(videos.find(v => v.file === 'first.mp4').subtitle).toBeUndefined();
      expect(videos.find(v => v.file === 'second.mp4').subtitle).toBe('second.vtt');
      expect(access).not.toHaveBeenCalled();
    } finally { access.mockRestore(); }
  });

  it('returns empty array for an empty folder', async () => {
    expect(await generateLessonsFromFolder(tmpDir)).toEqual([]);
  });

  it('groups root-level video files into a "Main Content" lesson', async () => {
    touch('01-intro.mp4');
    touch('02-second.mp4');
    const lessons = await generateLessonsFromFolder(tmpDir);
    expect(lessons).toHaveLength(1);
    expect(lessons[0]).toMatchObject({
      id: 'main-content',
      title: 'Main Content',
      folder: '',
    });
    expect(lessons[0].videos.map((v) => v.file)).toEqual(['01-intro.mp4', '02-second.mp4']);
  });

  it('surfaces .mkv files in lessons (regression guard for MKV support)', async () => {
    touch('Lesson 1/01-intro.mkv');
    const lessons = await generateLessonsFromFolder(tmpDir);
    const lesson1 = lessons.find((l) => l.title === 'Lesson 1');
    expect(lesson1).toBeDefined();
    expect(lesson1.videos).toEqual([{ title: '01-intro', file: '01-intro.mkv' }]);
  });

  it('surfaces .avi files in lessons', async () => {
    touch('Lesson 1/old-clip.avi');
    const lessons = await generateLessonsFromFolder(tmpDir);
    expect(lessons[0].videos).toEqual([{ title: 'old-clip', file: 'old-clip.avi' }]);
  });

  it('mixes .mp4 and .mkv siblings in the same lesson', async () => {
    touch('Lesson 1/01-intro.mp4');
    touch('Lesson 1/02-followup.mkv');
    const lessons = await generateLessonsFromFolder(tmpDir);
    const titles = lessons[0].videos.map((v) => v.file);
    expect(titles.sort()).toEqual(['01-intro.mp4', '02-followup.mkv']);
  });

  it('ignores extensions outside the supported set (.mov, .webm, .flv, .wmv, .srt, .pdf, text .ts)', async () => {
    touch('Lesson 1/clip.mov');
    touch('Lesson 1/clip.webm');
    touch('Lesson 1/clip.flv');
    touch('Lesson 1/clip.wmv');
    touch('Lesson 1/clip.srt');
    touch('Lesson 1/notes.pdf');
    fs.writeFileSync(path.join(tmpDir, 'Lesson 1', 'source.ts'), 'export const x = 1;\n');
    expect(await generateLessonsFromFolder(tmpDir)).toEqual([]);
  });

  it('strips any video extension from the title (not just .mp4)', async () => {
    touch('01-intro.mkv');
    touch('Lesson 1/02-followup.avi');
    const lessons = await generateLessonsFromFolder(tmpDir);
    const main = lessons.find((l) => l.id === 'main-content');
    const lesson1 = lessons.find((l) => l.title === 'Lesson 1');
    expect(main.videos[0].title).toBe('01-intro');
    expect(lesson1.videos[0].title).toBe('02-followup');
  });

  it('attaches a .vtt subtitle hint when a sibling .srt is present', async () => {
    touch('Lesson 1/01-intro.mkv');
    touch('Lesson 1/01-intro.srt');
    const lessons = await generateLessonsFromFolder(tmpDir);
    expect(lessons[0].videos[0]).toEqual({
      title: '01-intro',
      file: '01-intro.mkv',
      subtitle: '01-intro.vtt',
      subtitleLanguage: 'en',
      subtitleLabel: 'en',
      subtitles: [{ file: '01-intro.vtt', language: 'en', label: 'en' }],
    });
  });

  it('attaches an exact-base .vtt sidecar without a language tag', async () => {
    touch('Lesson 1/01-intro.mp4');
    touch('Lesson 1/01-intro.vtt');
    const [lesson] = await generateLessonsFromFolder(tmpDir);
    expect(lesson.videos[0].subtitles).toEqual([
      { file: '01-intro.vtt', language: 'en', label: 'en' },
    ]);
  });

  it('discovers language-tagged .vtt sidecars and puts the configured language first', async () => {
    process.env.SUBTITLE_LANGUAGE = 'pt-BR';
    touch('Módulo/Aula.mp4');
    touch('Módulo/Aula_es_ES.vtt');
    touch('Módulo/Aula_en_US.vtt');
    touch('Módulo/Aula_pt_BR.vtt');
    const [lesson] = await generateLessonsFromFolder(tmpDir);
    const video = lesson.videos[0];
    expect(video.subtitles).toEqual([
      { file: 'Aula_pt_BR.vtt', language: 'pt-BR', label: 'pt-BR' },
      { file: 'Aula_en_US.vtt', language: 'en-US', label: 'en-US' },
      { file: 'Aula_es_ES.vtt', language: 'es-ES', label: 'es-ES' },
    ]);
    expect(video).toMatchObject({
      subtitle: 'Aula_pt_BR.vtt',
      subtitleLanguage: 'pt-BR',
      subtitleLabel: 'pt-BR',
    });
  });

  it('maps tagged .srt sidecars to virtual .vtt names and prefers a real .vtt', async () => {
    touch('01.mp4');
    touch('01_pt_BR.srt');
    touch('01_en_US.vtt');
    touch('01_en_US.srt');
    const [lesson] = await generateLessonsFromFolder(tmpDir);
    expect(lesson.videos[0].subtitles).toEqual([
      { file: '01_en_US.vtt', language: 'en-US', label: 'en-US' },
      { file: '01_pt_BR.vtt', language: 'pt-BR', label: 'pt-BR' },
    ]);
  });

  it('does not attach sidecars whose names do not belong to the video base', async () => {
    touch('Aula.mp4');
    touch('Aula2_pt_BR.vtt');
    touch('Aula_extra.vtt');
    touch('Outra.vtt');
    touch('Aula_es_ES.srt');
    const [lesson] = await generateLessonsFromFolder(tmpDir);
    expect(lesson.videos[0].subtitles).toEqual([
      { file: 'Aula_es_ES.vtt', language: 'es-ES', label: 'es-ES' },
    ]);
  });

  it('uses configured subtitle language metadata', async () => {
    process.env.SUBTITLE_LANGUAGE = 'ru';
    process.env.SUBTITLE_LABEL = 'Русский';
    touch('Lesson 1/01-intro.mp4');
    touch('Lesson 1/01-intro.srt');
    const lessons = await generateLessonsFromFolder(tmpDir);
    expect(lessons[0].videos[0]).toMatchObject({
      subtitle: '01-intro.vtt',
      subtitleLanguage: 'ru',
      subtitleLabel: 'Русский',
    });
  });

  it('skips empty lesson directories (no videos = no lesson row)', async () => {
    fs.mkdirSync(path.join(tmpDir, 'Lesson Empty'));
    touch('Lesson 1/01.mp4');
    const lessons = await generateLessonsFromFolder(tmpDir);
    expect(lessons.map((l) => l.title)).toEqual(['Lesson 1']);
  });

  it('replaces underscores with spaces in titles', async () => {
    touch('my_intro_clip.mp4');
    const lessons = await generateLessonsFromFolder(tmpDir);
    expect(lessons[0].videos[0].title).toBe('my intro clip');
  });

  it('never produces duplicate or empty lesson ids', async () => {
    touch('root.mp4');
    touch('Main Content/video.mp4');
    touch('日本語/video.mp4');
    touch('1. Intro/video.mp4');
    touch('1 - Intro/video.mp4');

    const lessons = await generateLessonsFromFolder(tmpDir);
    const ids = lessons.map(lesson => lesson.id);
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('keeps legacy flat lesson ids and titles unchanged', async () => {
    touch('Lesson 1/01-intro.mp4');
    const [lesson] = await generateLessonsFromFolder(tmpDir);
    expect(lesson).toMatchObject({ id: 'lesson-1', title: 'Lesson 1', folder: 'Lesson 1' });
  });

  it('groups videos from nested folders into lessons named after their relative path', async () => {
    touch('TRILHA HUAWEI/Dominando eNSP/M3 - Certificado/3.2 - Backup.mp4');
    touch('TRILHA HUAWEI/Dominando eNSP/M3 - Certificado/3.1 - Emissão.mp4');
    touch('TRILHA HUAWEI/Dominando eNSP/M10 - Avançado/10.1 - Final.mp4');
    touch('TRILHA HUAWEI/Dominando eNSP/M2 - Mão na Massa/2.1 - Overview.mp4');

    const lessons = await generateLessonsFromFolder(tmpDir);

    expect(lessons.map(lesson => lesson.title)).toEqual([
      'TRILHA HUAWEI › Dominando eNSP › M2 - Mão na Massa',
      'TRILHA HUAWEI › Dominando eNSP › M3 - Certificado',
      'TRILHA HUAWEI › Dominando eNSP › M10 - Avançado',
    ]);
    expect(lessons[1]).toMatchObject({
      folder: 'TRILHA HUAWEI/Dominando eNSP/M3 - Certificado',
    });
    expect(lessons[1].videos.map(video => video.file)).toEqual([
      '3.1 - Emissão.mp4',
      '3.2 - Backup.mp4',
    ]);
  });

  it('traverses intermediate folders without videos and keeps Main Content first', async () => {
    touch('intro.mp4');
    touch('Módulo 1/Submódulo/01-aula.mp4');
    touch('Módulo vazio/leia-me.pdf');

    const lessons = await generateLessonsFromFolder(tmpDir);

    expect(lessons.map(lesson => lesson.folder)).toEqual(['', 'Módulo 1/Submódulo']);
    expect(lessons[0]).toMatchObject({ id: 'main-content', title: 'Main Content' });
    expect(lessons[1].videos.map(video => video.file)).toEqual(['01-aula.mp4']);
  });

  it('keeps same leaf names in different branches distinct, with stable video ids', async () => {
    touch('Trilha A/Módulo 1/01.mp4');
    touch('Trilha B/Módulo 1/01.mp4');

    const first = await generateLessonsFromFolder(tmpDir);
    const second = await generateLessonsFromFolder(tmpDir);

    expect(first).toHaveLength(2);
    expect(first.map(lesson => lesson.folder)).toEqual(['Trilha A/Módulo 1', 'Trilha B/Módulo 1']);
    expect(new Set(first.map(lesson => lesson.id)).size).toBe(2);
    expect(first.map(lesson => lesson.id)).toEqual(second.map(lesson => lesson.id));

    const firstIds = addVideoIds({ lessons: first }).lessons.flatMap(l => l.videos.map(v => v.id));
    const secondIds = addVideoIds({ lessons: second }).lessons.flatMap(l => l.videos.map(v => v.id));
    expect(new Set(firstIds).size).toBe(2);
    expect(firstIds).toEqual(secondIds);
  });

  it('lists an MPEG-TS video only when its remuxed MP4 exists in the cache', async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-remux-'));
    try {
      const tsPath = path.join(tmpDir, 'Módulo', 'Aula 1.ts');
      fs.mkdirSync(path.dirname(tsPath), { recursive: true });
      fs.writeFileSync(tsPath, Buffer.from([0x47, 0x40, 0x00, 0x10]));
      const options = { courseFolder: 'Curso', remuxDir: cacheDir };

      expect(await generateLessonsFromFolder(tmpDir, options)).toEqual([]);

      const cachePath = path.join(cacheDir, 'Curso', 'Módulo', 'Aula 1.mp4');
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.writeFileSync(cachePath, 'remuxed');

      const lessons = await generateLessonsFromFolder(tmpDir, options);
      expect(lessons).toHaveLength(1);
      expect(lessons[0]).toMatchObject({ folder: 'Módulo', title: 'Módulo' });
      expect(lessons[0].videos.map(video => video.file)).toEqual(['Aula 1.ts']);
    } finally {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('does not treat TypeScript .ts sources as videos even with a cache file present', async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-remux-'));
    try {
      touch('Módulo/index.ts');
      const cachePath = path.join(cacheDir, 'Curso', 'Módulo', 'index.mp4');
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.writeFileSync(cachePath, 'remuxed');
      expect(await generateLessonsFromFolder(tmpDir, { courseFolder: 'Curso', remuxDir: cacheDir })).toEqual([]);
    } finally {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('mixes cached MPEG-TS videos with regular videos in the same lesson', async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-remux-'));
    try {
      touch('Módulo/01 - intro.mp4');
      const tsPath = path.join(tmpDir, 'Módulo', '02 - aula.ts');
      fs.writeFileSync(tsPath, Buffer.from([0x47, 0x40, 0x00, 0x10]));
      const cachePath = path.join(cacheDir, 'Curso', 'Módulo', '02 - aula.mp4');
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.writeFileSync(cachePath, 'remuxed');
      const lessons = await generateLessonsFromFolder(tmpDir, { courseFolder: 'Curso', remuxDir: cacheDir });
      expect(lessons[0].videos.map(video => video.file)).toEqual(['01 - intro.mp4', '02 - aula.ts']);
    } finally {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('attaches sidecar subtitles inside nested folders and ignores hidden folders', async () => {
    touch('Trilha/Módulo/01-aula.mp4');
    touch('Trilha/Módulo/01-aula.srt');
    touch('.oculto/01-aula.mp4');

    const lessons = await generateLessonsFromFolder(tmpDir);

    expect(lessons).toHaveLength(1);
    expect(lessons[0].videos[0]).toMatchObject({
      title: '01-aula',
      file: '01-aula.mp4',
      subtitle: '01-aula.vtt',
      subtitleLanguage: 'en',
      subtitleLabel: 'en',
    });
  });
});

describe('generateCourseId', () => {
  it('preserves the legacy id for safe ASCII names', () => {
    expect(generateCourseId('Course Alpha 2')).toBe('course-alpha-2');
  });

  it('returns deterministic non-empty ids for non-Latin and punctuation-only names', () => {
    expect(generateCourseId('日本語')).toMatch(/^日本語-[a-f0-9]{8}$/);
    expect(generateCourseId('!!!')).toMatch(/^course-[a-f0-9]{8}$/);
    expect(generateCourseId('日本語')).toBe(generateCourseId('日本語'));
  });

  it('keeps names that used to collide distinct', () => {
    expect(generateCourseId('C++')).not.toBe(generateCourseId('C#'));
  });
});

describe('resolveRemuxCachePath', () => {
  it('maps .ts and mislabeled video extensions to the cached .mp4 path', () => {
    expect(resolveRemuxCachePath('Curso', 'Módulo/Aula.ts', '/cache'))
      .toBe('/cache/Curso/Módulo/Aula.mp4');
    expect(resolveRemuxCachePath('Curso', 'Módulo/Aula.mp4', '/cache'))
      .toBe('/cache/Curso/Módulo/Aula.mp4');
    expect(resolveRemuxCachePath('Curso', 'Módulo/Aula.mkv', '/cache'))
      .toBe('/cache/Curso/Módulo/Aula.mp4');
  });

  it('rejects paths without extension or escaping the cache root', () => {
    expect(resolveRemuxCachePath('Curso', 'Módulo/Aula', '/cache')).toBeNull();
    expect(resolveRemuxCachePath('Curso', '../fora.mp4', '/cache')).toBeNull();
  });
});
