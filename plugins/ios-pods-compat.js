const { withPodfile } = require('expo/config-plugins');

// Expo links pods statically; Swift AppCheckCore needs these two module maps.
const MODULE_PODS = ['GoogleUtilities', 'RecaptchaInterop'];
const DEPLOYMENT_FIX = `
    # MyTaskly: keep legacy pods within the app's supported deployment range.
    minimum_ios = Gem::Version.new(podfile_properties['ios.deploymentTarget'] || '15.1')
    installer.pods_project.targets.each do |target|
      target.build_configurations.each do |configuration|
        version = configuration.build_settings['IPHONEOS_DEPLOYMENT_TARGET']
        if version && version.match?(/\\A\\d+(?:\\.\\d+)*\\z/) && Gem::Version.new(version) < minimum_ios
          configuration.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = minimum_ios.to_s
        end
      end
    end
`;

module.exports = config => withPodfile(config, config => {
  let contents = config.modResults.contents;
  const expoModules = '  use_expo_modules!';
  const postInstall = '    # This is necessary for Xcode 14, because it signs resource bundles by default';
  const missing = MODULE_PODS.filter(name => !contents.includes(`pod '${name}', :modular_headers => true`));
  if (missing.length) {
    if (!contents.includes(expoModules)) throw new Error('Could not locate the Expo pod target');
    const declarations = missing.map(name => `  pod '${name}', :modular_headers => true`).join('\n');
    contents = contents.replace(expoModules, `${declarations}\n${expoModules}`);
  }
  if (!contents.includes('# MyTaskly: keep legacy pods')) {
    if (!contents.includes(postInstall)) throw new Error('Could not locate the iOS post-install hook');
    contents = contents.replace(postInstall, `${DEPLOYMENT_FIX}\n${postInstall}`);
  }
  config.modResults.contents = contents;
  return config;
});
