Pod::Spec.new do |s|
  s.name           = 'AppSubscription'
  s.version        = '1.0.0'
  s.summary        = 'Buys and restores the NorthKeep subscription through the App Store'
  s.description    = 'A thin layer over StoreKit 2 (ADR 0110). It returns what Apple signed and decides nothing about who has paid.'
  s.author         = 'NorthKeep'
  s.homepage       = 'https://northkeep.ai'
  s.license        = { :type => 'AGPL-3.0' }
  s.platforms      = { :ios => '15.1' }
  s.source         = { :git => '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.frameworks     = 'StoreKit', 'UIKit'
  s.source_files   = '**/*.{h,m,swift}'
end
