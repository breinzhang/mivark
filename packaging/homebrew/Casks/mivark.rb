cask "mivark" do
  version "0.1.0"

  # Replace the repository owner and SHA-256 placeholders with values for
  # the corresponding GitHub release before publishing the cask.
  on_arm do
    sha256 "REPLACE_WITH_REAL_ARM64_SHA256"
    url "https://github.com/YOUR_ORG/mivark/releases/download/v#{version}/Mivark-#{version}-darwin-arm64.zip"
  end

  on_intel do
    sha256 "REPLACE_WITH_REAL_X64_SHA256"
    url "https://github.com/YOUR_ORG/mivark/releases/download/v#{version}/Mivark-#{version}-darwin-x64.zip"
  end

  name "Mivark"
  desc "Minimal Markdown, JSON and image desktop viewer"
  homepage "https://github.com/YOUR_ORG/mivark"

  app "Mivark.app"

  # v1 不做自动更新:原生安装由本 Cask 管理,避免与 npm 渠道互相覆盖。
  auto_updates false
end
