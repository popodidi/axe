Pod::Spec.new do |s|
  s.name           = 'Attach'
  s.version        = '1.0.0'
  s.summary        = 'What goes with a message: pasted pictures and long texts'
  s.license        = 'MIT OR Apache-2.0'
  s.author         = 'Axe'
  s.homepage       = 'https://github.com/popodidi/axe'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: 'https://github.com/popodidi/axe.git' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '**/*.swift'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
end
