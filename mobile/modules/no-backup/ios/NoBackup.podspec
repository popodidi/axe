Pod::Spec.new do |s|
  s.name           = 'NoBackup'
  s.version        = '1.0.0'
  s.summary        = 'Exclude local store files from iOS backups'
  s.description    = 'Sets NSURLIsExcludedFromBackupKey on the local store directory on iOS.'
  s.author         = ''
  s.homepage       = 'https://axe.os'
  s.platforms      = { :ios => '16.4' }
  s.source         = { :git => '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = 'NoBackupModule.swift'
end
