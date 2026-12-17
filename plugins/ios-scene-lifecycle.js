const { withAppDelegate, withInfoPlist } = require('expo/config-plugins');

// Expo SDK 53 still creates the window in AppDelegate. The iOS 27 SDK
// requires it to belong to a UIScene. Keep this in prebuild so clean builds
// don't restore the legacy startup path.
const START_SCENE = `  // MyTaskly single-window scene lifecycle
  private var pendingLaunchOptions: [UIApplication.LaunchOptionsKey: Any] = [:]

  public override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    pendingLaunchOptions = launchOptions ?? [:]
    return true
  }

  func startScene(_ scene: UIWindowScene, options: UIScene.ConnectionOptions) -> UIWindow {
    if let window {
      window.windowScene = scene
      window.makeKeyAndVisible()
      return window
    }

    var launchOptions = pendingLaunchOptions
    pendingLaunchOptions.removeAll()
    if let context = options.urlContexts.first {
      launchOptions[.url] = context.url
      launchOptions[.sourceApplication] = context.options.sourceApplication
      launchOptions[.annotation] = context.options.annotation
    }
    if let activity = options.userActivities.first(where: { $0.activityType == NSUserActivityTypeBrowsingWeb }) {
      launchOptions[.userActivityDictionary] = [
        UIApplication.LaunchOptionsKey.userActivityType.rawValue: activity.activityType,
        "UIApplicationLaunchOptionsUserActivityKey": activity,
      ]
    }

    let delegate = ReactNativeDelegate()
    let factory = ExpoReactNativeFactory(delegate: delegate)
    delegate.dependencyProvider = RCTAppDependencyProvider()
    reactNativeDelegate = delegate
    reactNativeFactory = factory
    bindReactNativeFactory(factory)

    let window = UIWindow(windowScene: scene)
    self.window = window
    factory.startReactNative(withModuleName: "main", in: window, launchOptions: launchOptions)
    // Expo 53's dev launcher needs the prepared React factory and a window
    // when its application launch subscriber is notified.
    _ = super.application(UIApplication.shared, didFinishLaunchingWithOptions: launchOptions)
    return window
  }

`;

const SCENE_DELEGATE = `
@objc(MyTasklySceneDelegate)
class MyTasklySceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?

  func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
    guard let scene = scene as? UIWindowScene, let delegate = UIApplication.shared.delegate as? AppDelegate else { return }
    window = delegate.startScene(scene, options: options)
    self.scene(scene, openURLContexts: options.urlContexts)
  }

  func scene(_ scene: UIScene, openURLContexts contexts: Set<UIOpenURLContext>) {
    guard let delegate = UIApplication.shared.delegate as? AppDelegate else { return }
    for context in contexts {
      var options: [UIApplication.OpenURLOptionsKey: Any] = [.openInPlace: context.options.openInPlace]
      options[.sourceApplication] = context.options.sourceApplication
      options[.annotation] = context.options.annotation
      _ = delegate.application(UIApplication.shared, open: context.url, options: options)
    }
  }

  func scene(_ scene: UIScene, continue activity: NSUserActivity) {
    guard let delegate = UIApplication.shared.delegate as? AppDelegate else { return }
    _ = delegate.application(UIApplication.shared, continue: activity, restorationHandler: { _ in })
  }
}
`;

module.exports = config => {
  config = withInfoPlist(config, config => {
    config.modResults.UIApplicationSceneManifest = {
      UIApplicationSupportsMultipleScenes: false,
      UISceneConfigurations: {
        UIWindowSceneSessionRoleApplication: [{
          UISceneConfigurationName: 'MyTaskly',
          UISceneDelegateClassName: 'MyTasklySceneDelegate',
        }],
      },
    };
    return config;
  });
  return withAppDelegate(config, config => {
    const file = config.modResults;
    if (file.contents.includes('// MyTaskly single-window scene lifecycle')) return config;
    const start = file.contents.indexOf('  public override func application(');
    const end = file.contents.indexOf('  // Linking API', start);
    if (file.language !== 'swift' || start < 0 || end <= start ||
        !file.contents.slice(start, end).includes('window = UIWindow(frame: UIScreen.main.bounds)')) {
      throw new Error('The Expo 53 Swift AppDelegate template has changed; review the scene lifecycle plugin.');
    }
    file.contents = `${file.contents.slice(0, start)}${START_SCENE}${file.contents.slice(end)}${SCENE_DELEGATE}`;
    return config;
  });
};
