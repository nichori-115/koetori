import type { DesktopCapturerSource, DisplayMediaRequestHandlerHandlerRequest, Streams } from 'electron';

const ALLOWED_REQUEST_PERMISSIONS = new Set(['media', 'display-capture', 'clipboard-sanitized-write']);
const ALLOWED_CHECK_PERMISSIONS = new Set(['media', 'display-capture', 'clipboard-sanitized-write', 'speaker-selection']);

export function isAllowedPermissionRequest(permission: string): boolean {
  return ALLOWED_REQUEST_PERMISSIONS.has(permission);
}

export function isAllowedPermissionCheck(permission: string): boolean {
  return ALLOWED_CHECK_PERMISSIONS.has(permission);
}

/**
 * Resolves a renderer getDisplayMedia() request to system loopback audio.
 * On Windows/Linux, audio-only requests (videoRequested: false) use WASAPI/system loopback
 * directly without starting screen video capture. When video is requested (or on macOS where
 * ScreenCaptureKit requires a screen source), the primary screen is attached and discarded
 * by the renderer.
 */
export async function resolveDisplayMediaRequest(
  request: Pick<DisplayMediaRequestHandlerHandlerRequest, 'audioRequested' | 'videoRequested'>,
  getScreenSources: () => Promise<Pick<DesktopCapturerSource, 'id' | 'name'>[]>,
  platform: string = process.platform,
): Promise<Streams> {
  if (!request.audioRequested) return {};
  if (!request.videoRequested && platform !== 'darwin') {
    return { audio: 'loopback' };
  }
  const sources = await getScreenSources();
  if (!sources[0]) return {};
  return { video: sources[0] as DesktopCapturerSource, audio: 'loopback' };
}
