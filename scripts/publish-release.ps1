# Publishes a release, for "Release app" and for "Release extension".
#
#   ./scripts/publish-release.ps1 -Kind app -Tag app-v0.1.1 -Repository owner/name `
#     -Manifest latest.json -Assets installer.exe,installer.exe.sig -Title "Ritsu app-v0.1.1" `
#     -Notes "..." -GenerateNotes
#   ./scripts/publish-release.ps1 -Kind extension -Tag ext-v0.1.1 -Repository owner/name `
#     -Assets a.zip,b.zip,c.xpi [-Manifest updates.json] -Title "..." -Notes "..."
#   ./scripts/publish-release.ps1 -PrepareOnly -Kind extension -Tag ext-v0.1.1 -Repository owner/name
#
# A release has two homes. The release of its tag holds all of its files. A
# release with a fixed tag holds only the manifest that installed copies read:
# latest.json for the app, updates.json for the Firefox extension. That
# manifest, and with it the "Latest" mark, only moves on. A run for a release
# older than the published one repairs that release's own files and leaves
# the shared manifest alone.
#
# A release is usually made on GitHub before the run: making it makes the tag,
# and the tag starts the workflow. The run then adds the files to that release
# and leaves its title and notes alone.
#
# -PrepareOnly sets right where the release stands among the others, and does
# nothing else. The workflows run that first thing, before anything is built:
# a release made on GitHub is the "Latest" one by default, which is wrong for
# everything but the app's newest plain release, and a failed build must not
# leave the releases page pointing the wrong way.
#
# Without -Manifest, only the release of the tag is published: that is an
# extension release without a signed build in it.
#
# Reading the published manifest and then replacing it is not one step, and
# neither is taking the "Latest" mark off one release and putting it on
# another. That is safe only because no two releases run at once: both
# workflows share one concurrency group. Run it from anywhere else, and two
# releases could each decide the other is the older one, or leave the mark on
# the wrong release.
#
# gh is read by its exit code, never by whether it printed anything. In a
# PowerShell condition a command that prints nothing reads as false even when
# it succeeded, which is how a guard written that way quietly stops guarding.
# scripts/publish-release.test.ts runs this script against a stand-in for gh.
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('app', 'extension')]
    [string] $Kind,

    [Parameter(Mandatory = $true)]
    [string] $Tag,

    [Parameter(Mandatory = $true)]
    [string] $Repository,

    # The new shared manifest, relative to the repository. Empty for none.
    [string] $Manifest = '',

    # The other files of the release of the tag.
    [string[]] $Assets = @(),

    [string] $Title = '',
    [string] $Notes = '',
    [switch] $GenerateNotes,
    [switch] $PrepareOnly
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# The script that knows the shared manifest of this kind: how to name the
# release that holds it, and whether one manifest may replace another.
$manifestScript = if ($Kind -eq 'app') { 'scripts/release-manifest.mjs' } else { 'scripts/extension-updates.mjs' }
$published = ''
$older = $false

# A pre-release, such as 1.0.0-beta.1, is for those who go and get it. It is
# published as a pre-release, is never "Latest", and does not replace the
# shared manifest: installed copies read that, and they are not offered
# anything but a plain release.
$preRelease = $Tag -match '^(app|ext)-v\d+\.\d+\.\d+-'

function Get-GhExitCode {
    # Runs gh and shows nothing of it; returns its exit code. For looking
    # something up that may not be there, where "not found" is an answer and
    # not an error. The error preference is relaxed for the call, so that
    # nothing the command prints can end the script: on GitHub's runners a
    # muted command that failed ended it once, without a word.
    param([string[]] $Arguments)
    $preference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & gh @Arguments *> $null
        return $LASTEXITCODE
    } catch {
        return 1
    } finally {
        $ErrorActionPreference = $preference
    }
}

function Get-SharedTag {
    # Asks the script that owns the name of the release that holds the shared
    # manifest. Nothing, when it says nothing: a failed command prints
    # nothing, and calling a method on that would be an error of its own.
    param([string] $Script)
    $said = & node $Script tag
    if ($null -eq $said) {
        return ''
    }
    return ([string]$said).Trim()
}

function Test-Release {
    # Whether a release with that tag exists.
    param([string] $ReleaseTag)
    return (Get-GhExitCode @('release', 'view', $ReleaseTag)) -eq 0
}

function Invoke-Gh {
    # Runs gh, and stops the release when it fails.
    param([string[]] $Arguments)
    & gh @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "gh $($Arguments[0]) $($Arguments[1]) failed with exit code $LASTEXITCODE."
    }
}

function Give-LatestBack {
    # "Latest" belongs to the app's newest plain release. Which one that is,
    # the app's shared manifest says. Taking the mark off a release does not
    # hand it to anyone, so this follows every time it is taken off, and the
    # releases page never shows an extension release or a pre-release as the
    # latest one. Until the first release of the app there is nothing to give.
    $appShared = Get-SharedTag 'scripts/release-manifest.mjs'
    if ($LASTEXITCODE -ne 0 -or -not $appShared) {
        throw "Could not learn which release holds the app's shared manifest."
    }
    # A file name of this run's own: nothing else on the machine writes to it.
    # The file itself is removed again, because gh will not write over one
    # that is there.
    $newestFile = (New-TemporaryFile).FullName
    Remove-Item -LiteralPath $newestFile -ErrorAction SilentlyContinue
    $fetched = (Get-GhExitCode @('release', 'download', $appShared, '--pattern', 'latest.json', '--output', $newestFile)) -eq 0
    if (-not ($fetched -and (Test-Path -LiteralPath $newestFile))) {
        # Whatever a failed download left behind goes.
        Remove-Item -LiteralPath $newestFile -ErrorAction SilentlyContinue
        if (Test-Release $appShared) {
            # Not the same as the app not being released yet, which is quiet.
            Write-Host "The release $appShared exists, but the app's manifest could not be fetched. So it is not known where the 'Latest' mark belongs, and the releases page may show no release as latest."
        }
        return
    }
    # A manifest that is not what it should be is no reason to fail a run
    # whose files may already be out: said, not failed, like the rest here.
    $newest = $null
    try {
        $newest = (Get-Content -LiteralPath $newestFile -Raw | ConvertFrom-Json -ErrorAction Stop).version
    } catch {
        $newest = $null
    }
    Remove-Item -LiteralPath $newestFile -ErrorAction SilentlyContinue
    if (-not $newest) {
        Write-Host "The app's manifest in $appShared does not name a version. So it is not known where the 'Latest' mark belongs; the releases page may show another release as latest."
        return
    }
    $given = (Get-GhExitCode @('release', 'edit', "app-v$newest", '--latest')) -eq 0
    if (-not $given) {
        # The release may have been deleted since. Nothing is left to give the
        # mark to then, and the work of the run is done: said, not failed.
        Write-Host "Could not give the 'Latest' mark back to app-v$newest, the newest plain release. It may have been deleted; the releases page may show another release as latest."
    }
}

function Set-ReleasePlace {
    # Where the release of the tag stands among the others, for a release
    # that exists. "Latest" belongs to the app's newest plain release alone,
    # and a pre-release is marked as one even when it was not made that way.
    # The publish below moves "Latest" to this release if it has earned it.
    if ($preRelease) {
        Invoke-Gh @('release', 'edit', $Tag, '--prerelease', '--latest=false')
    } else {
        Invoke-Gh @('release', 'edit', $Tag, '--latest=false')
    }
    Give-LatestBack
}

if ($PrepareOnly) {
    if (Test-Release $Tag) {
        Set-ReleasePlace
    }
    # An exit code of its own: in the way GitHub runs a step, a script that
    # just ends reports the exit code of the last external command, and the
    # last one here failed on purpose (the lookup of a release not made yet).
    exit 0
}

# Nothing is published with a file missing, and nothing is published at all
# with the wrong version of a manifest, so all of it is looked at first.
$files = @($Assets | Where-Object { $_ }) + @($Manifest | Where-Object { $_ })
foreach ($file in $files) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) {
        throw "There is no file `"$file`" to publish."
    }
}
$sharedTag = Get-SharedTag $manifestScript
if ($LASTEXITCODE -ne 0 -or -not $sharedTag) {
    throw "Could not learn which release holds the shared manifest."
}

# A release makes its tag when the tag is not there yet. Left alone, gh puts
# that tag on the main branch, whatever this run built. It belongs on the
# commit this run built from, which GitHub names in GITHUB_SHA. A run started
# by pushing the tag finds the tag there already, and this changes nothing.
$target = if ($env:GITHUB_SHA) { @('--target', $env:GITHUB_SHA) } else { @() }

$sharedExists = $false
if ($Manifest -and -not $preRelease) {
    $sharedExists = Test-Release $sharedTag
}
if ($Manifest -and $sharedExists) {
    # "There is no published manifest yet" and "it could not be fetched" are
    # not the same thing. The first lets this release say what is newest; the
    # second has to stop it, or a failed download would let an older release
    # through as though it were the first.
    # A file name of this run's own, and no file: gh will not write over one.
    $published = (New-TemporaryFile).FullName
    Remove-Item -LiteralPath $published -ErrorAction SilentlyContinue
    $fetched = (Get-GhExitCode @('release', 'download', $sharedTag, '--pattern', (Split-Path -Leaf $Manifest), '--output', $published)) -eq 0
    if (-not ($fetched -and (Test-Path -LiteralPath $published))) {
        Remove-Item -LiteralPath $published -ErrorAction SilentlyContinue
        throw "The release $sharedTag exists, but its manifest could not be fetched. Nothing is published until that is seen to."
    }
    & node $manifestScript compare --published $published --candidate $Manifest
    if ($LASTEXITCODE -eq 3) {
        $older = $true
    } elseif ($LASTEXITCODE -ne 0) {
        throw "The new manifest could not be compared with the published one."
    }
}

# 1. The release of the tag, with all of its files. It usually exists already:
#    it was made on GitHub, which made the tag with it and so started this
#    run. Then the files are added to it, and its title and notes stay as
#    they were written. It may also be left over from an earlier run: then the
#    files replace the old ones.
if (Test-Release $Tag) {
    if ($files.Count -gt 0) {
        Invoke-Gh (@('release', 'upload', $Tag) + $files + @('--clobber'))
    }
    Set-ReleasePlace
} else {
    $create = @('release', 'create', $Tag) + $files + @('--title', $Title, '--notes', $Notes, '--latest=false')
    if ($preRelease) {
        $create += '--prerelease'
    }
    if ($GenerateNotes) {
        $create += '--generate-notes'
    }
    Invoke-Gh ($create + $target)
}

# 2. The shared manifest, at the address installed copies read. Only forward,
#    and only for a plain release.
if (-not $Manifest -or $preRelease) {
    if ($Manifest) {
        Write-Host "$Tag is a pre-release: published as one, and offered to nobody through the shared manifest."
    }
    exit 0
}
if ($older) {
    # "Latest" was given back to the published one when it was taken off this
    # release above.
    Write-Host "$Tag is older than the published release. The shared manifest stays where it is."
    exit 0
}
if ($Kind -eq 'app') {
    Invoke-Gh @('release', 'edit', $Tag, '--latest')
}
if ($sharedExists) {
    Invoke-Gh @('release', 'upload', $sharedTag, $Manifest, '--clobber')
} else {
    $shared = @{
        app       = @('Ritsu updates', 'This is not a release to download. It only holds latest.json, which tells installed copies of Ritsu which version is the newest; those are the releases named app-v*.')
        extension = @('Ritsu extension updates', 'This is not a release to download. It only holds updates.json, which tells Firefox where the newest version of the Ritsu extension is; those are the releases named ext-v*.')
    }[$Kind]
    Invoke-Gh (@('release', 'create', $sharedTag, $Manifest, '--title', $shared[0], '--notes', $shared[1], '--prerelease', '--latest=false') + $target)
}
# Only when there was a published manifest to fetch.
if ($published) {
    Remove-Item -LiteralPath $published -ErrorAction SilentlyContinue
}

# For the same reason as above: the exit code is this script's own, not that
# of the last external command it ran.
exit 0
