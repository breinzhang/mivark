cask "mivark" do
  version "RELEASE_VERSION"

  on_arm do
    sha256 "RELEASE_SHA_ARM64"
    url "https://github.com/RELEASE_REPOSITORY/releases/download/v#{version}/Mivark-#{version}-darwin-arm64.zip"
  end

  on_intel do
    sha256 "RELEASE_SHA_X64"
    url "https://github.com/RELEASE_REPOSITORY/releases/download/v#{version}/Mivark-#{version}-darwin-x64.zip"
  end

  name "Mivark"
  desc "Local Markdown editor and JSON and image viewer"
  homepage "https://github.com/RELEASE_REPOSITORY"

  app "Mivark.app"
end
