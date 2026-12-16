Pod::Spec.new do |s|
  s.name           = 'PcmRecorder'
  s.version        = '0.1.0'
  s.summary        = '16kHz mono PCM streaming recorder with background audio and WAV segment slicing'
  s.description    = 'Local Expo Module for Peacockery Meetily Mobile'
  s.license        = 'MIT'
  s.author         = 'Peacockery Studio'
  s.homepage       = 'https://peacockery.studio'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { :git => '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'AVFoundation'
  s.source_files = '**/*.swift'
end
