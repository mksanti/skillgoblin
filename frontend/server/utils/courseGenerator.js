import { addVideoIds } from './videoIdentity.js';
import fs from 'fs';
import path from 'path';
import {
  generateCourseId,
  generateLegacyId,
  shortStableHash,
  naturalSort,
  VIDEO_EXTENSIONS,
  getRemuxCacheDir,
  isMpegTsFile,
  resolveRemuxCachePath
} from './courseHelpers';
import { applyCourseJsonOverride } from './courseJsonOverride.js';

function isVideoFile(name) {
  return VIDEO_EXTENSIONS.has(path.extname(name).toLowerCase());
}

function stripVideoExt(name) {
  return name.replace(/\.[^.]+$/, '');
}

const SUBTITLE_EXTENSIONS = ['.vtt', '.srt'];
const LANGUAGE_TAG_RE = /^[A-Za-z]{2,3}(?:[_-][A-Za-z0-9]{2,8})*$/;

// Turn filename tags such as pt_BR, en_US or zh_Hans into BCP 47-ish
// language codes (pt-BR, en-US, zh-Hans) that the browser can expose on the
// <track> element.
function normalizeSubtitleLanguage(rawTag) {
  return String(rawTag || '')
    .trim()
    .replace(/_/g, '-')
    .split('-')
    .filter(Boolean)
    .map((part, index) => {
      if (index === 0) return part.toLowerCase();
      if (/^[A-Za-z]{4}$/.test(part)) return part[0].toUpperCase() + part.slice(1).toLowerCase();
      if (/^(?:[A-Za-z]{2}|\d{3})$/.test(part)) return part.toUpperCase();
      return part.toLowerCase();
    })
    .join('-');
}

// Recognise sidecars named after the video base:
//   base.vtt / base.srt             -> configured SUBTITLE_LANGUAGE
//   base_pt_BR.vtt / base.pt-BR.srt -> language from the filename tag
function parseSubtitleEntry(name, base) {
  if (!name.toLowerCase().startsWith(base.toLowerCase())) return null;
  const extIndex = name.lastIndexOf('.');
  if (extIndex <= 0) return null;
  const ext = name.slice(extIndex).toLowerCase();
  if (!SUBTITLE_EXTENSIONS.includes(ext)) return null;
  const suffix = name.slice(0, extIndex).slice(base.length);
  if (suffix === '') return { languageTag: '', ext };
  if (!['.', '_', '-'].includes(suffix[0])) return null;
  const languageTag = suffix.slice(1);
  if (!LANGUAGE_TAG_RE.test(languageTag)) return null;
  return { languageTag, ext };
}

function subtitleTracksForVideo(base, subtitleEntries, defaultLanguage, defaultLabel) {
  const preferred = normalizeSubtitleLanguage(defaultLanguage);
  const preferredPrimary = preferred.split('-')[0];
  const byLanguage = new Map();

  for (const name of subtitleEntries) {
    const parsed = parseSubtitleEntry(name, base);
    if (!parsed) continue;
    const isTagged = parsed.languageTag !== '';
    const language = isTagged ? normalizeSubtitleLanguage(parsed.languageTag) : preferred;
    const key = language.toLowerCase();
    // .vtt is served as-is; .srt keeps the virtual .vtt name and the content
    // endpoint converts the sibling .srt on demand.
    const file = parsed.ext === '.vtt'
      ? name
      : `${name.slice(0, -parsed.ext.length)}.vtt`;
    const candidate = {
      file,
      language,
      label: isTagged ? language : defaultLabel,
      ext: parsed.ext,
    };
    const existing = byLanguage.get(key);
    const better = !existing
      || (candidate.ext === '.vtt' && existing.ext !== '.vtt')
      || (candidate.ext === existing.ext && candidate.file.localeCompare(existing.file) < 0);
    if (better) byLanguage.set(key, candidate);
  }

  const rank = (language) => {
    const lower = language.toLowerCase();
    if (lower === preferred.toLowerCase()) return 0;
    if (lower.split('-')[0] === preferredPrimary) return 1;
    return 2;
  };

  return [...byLanguage.values()]
    .sort((a, b) => rank(a.language) - rank(b.language)
      || a.language.localeCompare(b.language)
      || a.file.localeCompare(b.file))
    .map(({ file, language, label }) => ({ file, language, label }));
}

// Both the course root and lesson folders have already been listed. Avoid
// extra filesystem requests for regular videos, particularly on network
// shares. A .ts entry is only listed as a video when it is really MPEG-TS
// (not TypeScript) and its remuxed .mp4 already exists in the cache.
async function videosInFolder(entries, dirPath, relativePath, courseFolder, remuxDir) {
  const subtitleEntries = entries
    .filter(entry => !entry.isDirectory()
      && SUBTITLE_EXTENSIONS.some(ext => entry.name.toLowerCase().endsWith(ext)))
    .map(entry => entry.name);
  const language = String(process.env.SUBTITLE_LANGUAGE || 'en').trim() || 'en';
  const label = String(process.env.SUBTITLE_LABEL || language).trim() || language;
  const videos = [];
  for (const entry of entries) {
    if (entry.isDirectory() || !isVideoFile(entry.name)) continue;
    if (path.extname(entry.name).toLowerCase() === '.ts') {
      const fullPath = path.join(dirPath, entry.name);
      if (!isMpegTsFile(fullPath)) continue;
      const relativeVideoPath = relativePath ? `${relativePath}/${entry.name}` : entry.name;
      const cachePath = resolveRemuxCachePath(courseFolder, relativeVideoPath, remuxDir);
      if (!cachePath || !fs.existsSync(cachePath)) continue;
    }
    const base = stripVideoExt(entry.name);
    const video = { title: base.replace(/_/g, ' '), file: entry.name };
    const tracks = subtitleTracksForVideo(base, subtitleEntries, language, label);
    if (tracks.length > 0) {
      video.subtitles = tracks;
      // Legacy single-track fields stay populated for older clients.
      video.subtitle = tracks[0].file;
      video.subtitleLanguage = tracks[0].language;
      video.subtitleLabel = tracks[0].label;
    }
    videos.push(video);
  }
  return videos.sort((a, b) => naturalSort(a, b));
}

const LESSON_TITLE_SEPARATOR = ' › ';

// A directory with videos becomes a lesson. Nested directories are titled by
// their path relative to the course root so modules with the same leaf name
// (for example "Módulo 1" under two different trilhas) stay distinguishable.
function lessonTitleFromPath(relativePath) {
  return relativePath.split('/').join(LESSON_TITLE_SEPARATOR);
}

function claimLessonId(baseId, collisionKey, usedLessonIds) {
  let lessonId = baseId;
  if (usedLessonIds.has(lessonId)) {
    lessonId = `${lessonId || 'lesson'}-${shortStableHash(collisionKey)}`;
  }
  let suffix = 2;
  const baseLessonId = lessonId;
  while (usedLessonIds.has(lessonId)) {
    lessonId = `${baseLessonId}-${suffix++}`;
  }
  usedLessonIds.add(lessonId);
  return lessonId;
}

// Function to generate lessons from the folder structure. Every directory
// that directly contains supported video files becomes a lesson, no matter
// how deep it sits under the course root. Intermediate folders without
// videos are traversed but produce no lesson row.
export const generateLessonsFromFolder = async (coursePath, options = {}) => {
  const courseFolder = options.courseFolder || path.basename(path.resolve(coursePath));
  const remuxDir = options.remuxDir || getRemuxCacheDir();
  const lessons = [];
  const usedLessonIds = new Set();

  const walk = async (dirPath, relativePath) => {
    const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
    const dirVideos = await videosInFolder(entries, dirPath, relativePath, courseFolder, remuxDir);

    if (dirVideos.length > 0) {
      if (!relativePath) {
        usedLessonIds.add('main-content');
        lessons.push({
          id: 'main-content',
          title: 'Main Content',
          folder: '',
          videos: dirVideos,
        });
      } else {
        const segments = relativePath.split('/');
        // Keep old flat lesson IDs for progress compatibility; nested paths
        // get a deterministic hashed ID so identical leaf names don't collide.
        const baseId = segments.length === 1
          ? (generateLegacyId(segments[0]) || generateCourseId(segments[0]))
          : generateCourseId(relativePath);
        const lessonId = claimLessonId(baseId, relativePath, usedLessonIds);

        dirVideos.sort((a, b) => naturalSort(a, b));

        lessons.push({
          id: lessonId,
          title: lessonTitleFromPath(relativePath),
          folder: relativePath,
          videos: dirVideos,
        });
      }
    }

    const childDirs = entries
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

    for (const childDir of childDirs) {
      const childRelativePath = relativePath
        ? `${relativePath}/${childDir.name}`
        : childDir.name;
      await walk(path.join(dirPath, childDir.name), childRelativePath);
    }
  };

  await walk(coursePath, '');

  lessons.sort((a, b) => {
    if (a.folder === '') return -1;
    if (b.folder === '') return 1;
    return a.folder.localeCompare(b.folder, undefined, { numeric: true, sensitivity: 'base' });
  });
  return lessons;
};

// Generate course metadata from folder structure, then layer course.json
// overrides on top so the operator's intent wins over auto-detection.
export const generateCourseJson = async (courseDir, coursePath) => {
  const courseId = generateCourseId(courseDir);
  const lessons = await generateLessonsFromFolder(coursePath, { courseFolder: courseDir });

  const autoDetected = {
    id: courseId,
    title: courseDir,
    description: `Course: ${courseDir}`,
    thumbnail: 'thumbnail.png',
    category: 'Uncategorized',
    releaseDate: new Date().toISOString().split('T')[0],
    lessons,
    lastUpdate: Date.now(),
  };

  const merged = applyCourseJsonOverride(coursePath, autoDetected);
  return addVideoIds(merged);
};
