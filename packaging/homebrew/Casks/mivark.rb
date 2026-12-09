cask "mivark" do
  version "RELEASE_VERSION"

  sha256 "RELEASE_SHA_ARM64"
  url "https://github.com/RELEASE_REPOSITORY/releases/download/v#{version}/Mivark-#{version}-darwin-arm64.zip"

  name "Mivark"
  desc "Local Markdown editor and JSON and image viewer"
  homepage "https://github.com/RELEASE_REPOSITORY"

  auto_updates true
  depends_on arch: :arm64

  app "RELEASE_PRODUCT_NAME.app"
end
