// Each test file runs in its own process. Point the library folder at a
// temporary folder before loading any application module.
export function useMedia(dir) {
  process.env.RT2_MEDIA = dir;
}
