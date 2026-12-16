const { withAndroidManifest } = require("@expo/config-plugins");

/**
 * Registers PcmRecorderService as a microphone foreground service on Android
 * so live meeting capture continues reliably when backgrounded or screen-locked.
 */
function withPcmRecorder(config) {
  return withAndroidManifest(config, (modConfig) => {
    const manifest = modConfig.modResults.manifest;
    const application = manifest.application?.[0];
    if (!application) {
      return modConfig;
    }

    if (!Array.isArray(application.service)) {
      application.service = [];
    }

    const serviceName = "studio.peacockery.meetily.pcmrecorder.PcmRecorderService";
    const exists = application.service.some(
      (svc) => svc.$?.["android:name"] === serviceName
    );

    if (!exists) {
      application.service.push({
        $: {
          "android:name": serviceName,
          "android:exported": "false",
          "android:foregroundServiceType": "microphone",
        },
      });
    }

    return modConfig;
  });
}

module.exports = withPcmRecorder;
