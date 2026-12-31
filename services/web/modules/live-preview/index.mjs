import Settings from '@overleaf/settings'

let LivePreviewModule = {}

// Active only when a TeXpresso image is configured, either through the
// OVERLEAF_TEXPRESSO_IMAGE environment variable or Settings.livePreview.image.
if (!process.env.OVERLEAF_TEXPRESSO_IMAGE && Settings.livePreview?.image) {
  // The manager and controllers read the image from the environment.
  process.env.OVERLEAF_TEXPRESSO_IMAGE = Settings.livePreview.image
}

if (process.env.OVERLEAF_TEXPRESSO_IMAGE) {
  const { default: router } = await import('./app/src/LivePreviewRouter.mjs')

  LivePreviewModule = {
    router,
    hooks: {
      promises: {
        // Contributes `ol-livePreviewEnabled` to the editor page meta tags
        editorMeta: async () => ({ livePreviewEnabled: true }),
      },
    },
  }
}

export default LivePreviewModule
