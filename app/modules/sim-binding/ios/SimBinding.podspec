require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

# Local-only module (issue 47, SIM binding on iPhone). Same shape as the
# podspecs of Expo's own modules (e.g. expo-crypto). The Swift code uses
# iOS 27 APIs behind `if #available`, so it needs the Xcode 27 SDK to
# compile; eas.json pins an Xcode 27 build image for that reason.
Pod::Spec.new do |s|
  s.name           = 'SimBinding'
  s.version        = package['version']
  s.summary        = package['description']
  s.description    = package['description']
  s.license        = 'UNLICENSED'
  s.author         = 'Trigun Robotic Systems'
  s.homepage       = 'https://trigunrobotics.com'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'CoreTelephony'

  s.source_files = "**/*.{h,m,swift}"
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
