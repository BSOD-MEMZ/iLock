#requires -Version 5.1
<#
  iLock Windows SMTC bridge.

  Two modes share this file:
    poll    - stays alive, emits JSON snapshots (one per line) to stdout with
              session metadata, playback controls, timeline and artwork.
    command - reads one JSON command per stdin line and executes it against the
              matching SMTC session, answering with a JSON line on stdout.

  Only Windows PowerShell 5.1 is required.  WinRT async results that PowerShell
  cannot project directly (IRandomAccessStream) are reached through reflection;
  this keeps album art working without a native module or an extra runtime.
#>
param(
  [ValidateSet('poll', 'command')][string]$Mode = 'poll',
  [int]$ParentPid = 0
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8
[Console]::InputEncoding = $utf8
$OutputEncoding = $utf8

Add-Type -AssemblyName System.Runtime.WindowsRuntime
[Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime] | Out-Null
[Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.Streams.IRandomAccessStreamWithContentType, Windows.Storage.Streams, ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.Streams.DataReader, Windows.Storage.Streams, ContentType=WindowsRuntime] | Out-Null

$script:AsTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and
  $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

$script:StreamFlags = [System.Reflection.BindingFlags]'Public,NonPublic,Instance,Static,DeclaredOnly'
$script:StreamSizeMethod = [Windows.Storage.Streams.IRandomAccessStream].GetMethod('get_Size', $script:StreamFlags)
$script:GetInputStreamMethod = [Windows.Storage.Streams.IRandomAccessStream].GetMethod('GetInputStreamAt', $script:StreamFlags)

function Await-WinRt {
  param(
    [Parameter(Mandatory = $true)]$Operation,
    [Parameter(Mandatory = $true)][Type]$ResultType,
    [int]$TimeoutMs = 4000
  )
  $task = $script:AsTaskGeneric.MakeGenericMethod($ResultType).Invoke($null, @($Operation))
  if (-not $task.Wait($TimeoutMs)) { throw 'WinRT operation timed out' }
  return $task.Result
}

function Get-Manager {
  if ($null -eq $script:Manager) {
    $script:Manager = Await-WinRt (
      [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()
    ) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]) 8000
  }
  return $script:Manager
}

function Get-KeyedSessions {
  param([Parameter(Mandatory = $true)]$Manager)
  $sessions = @($Manager.GetSessions())
  $totals = @{}
  foreach ($session in $sessions) {
    $appId = [string]$session.SourceAppUserModelId
    $totals[$appId] = 1 + [int]$totals[$appId]
  }
  $seen = @{}
  $out = New-Object System.Collections.ArrayList
  foreach ($session in $sessions) {
    $appId = [string]$session.SourceAppUserModelId
    $ordinal = [int]$seen[$appId]
    $seen[$appId] = $ordinal + 1
    $key = if ([int]$totals[$appId] -gt 1) { "$appId#$ordinal" } else { $appId }
    [void]$out.Add([pscustomobject]@{ Key = $key; AppId = $appId; Session = $session })
  }
  return $out.ToArray()
}

function Get-BoolProperty {
  param($Object, [string]$Name)
  if ($null -eq $Object) { return $false }
  $property = $Object.PSObject.Properties[$Name]
  if ($null -eq $property) { return $false }
  try { return [bool]$property.Value } catch { return $false }
}

function Read-Thumbnail {
  param($Thumbnail)
  if ($null -eq $Thumbnail) { return $null }
  $stream = Await-WinRt (
    $Thumbnail.OpenReadAsync()
  ) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType]) 4000
  if ($null -eq $stream) { return $null }
  $size = [int64]$script:StreamSizeMethod.Invoke($stream, @())
  if ($size -le 0 -or $size -gt 8388608) { return $null }
  $input = $script:GetInputStreamMethod.Invoke($stream, @([uint64]0))
  if ($null -eq $input) { return $null }
  $reader = New-Object Windows.Storage.Streams.DataReader($input)
  try {
    [void](Await-WinRt ($reader.LoadAsync([uint32]$size)) ([uint32]) 5000)
    $bytes = New-Object byte[] $size
    $reader.ReadBytes($bytes)
    return $bytes
  } finally {
    $reader.Dispose()
  }
}

function Get-BytesHash {
  param([byte[]]$Bytes)
  if ($null -eq $Bytes -or $Bytes.Length -eq 0) { return $null }
  $sha1 = [System.Security.Cryptography.SHA1]::Create()
  try {
    return (([System.BitConverter]::ToString($sha1.ComputeHash($Bytes)) -replace '-', '').ToLowerInvariant())
  } finally {
    $sha1.Dispose()
  }
}

function Get-MetadataInfo {
  param($Session)
  try {
    $props = Await-WinRt (
      $Session.TryGetMediaPropertiesAsync()
    ) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties]) 3000
  } catch {
    return $null
  }
  if ($null -eq $props) { return $null }
  $title = [string]$props.Title
  $artist = [string]$props.Artist
  if (-not $artist) { $artist = [string]$props.AlbumArtist }
  if (-not $artist) { $artist = [string]$props.Subtitle }
  $album = [string]$props.AlbumTitle
  $track = [int]$props.TrackNumber
  $signature = "$title`n$artist`n$album`n$track"
  $thumbnail = $null
  try { $thumbnail = $props.Thumbnail } catch {}
  return [pscustomobject]@{
    Title = $title
    Artist = $artist
    Album = $album
    TrackNumber = $track
    Signature = $signature
    Thumbnail = $thumbnail
  }
}

function Get-TimelineState {
  param($Session, $PlaybackInfo, [double]$NowMs)
  $status = [string]$PlaybackInfo.PlaybackStatus
  $playing = $status -eq 'Playing'
  try {
    $timeline = $Session.GetTimelineProperties()
  } catch {
    return [pscustomobject]@{
      HasProgress = $false
      Seekable = $false
      PositionMs = 0.0
      StartMs = 0.0
      EndMs = 0.0
      MinSeekMs = 0.0
      MaxSeekMs = 0.0
    }
  }
  $start = [double]$timeline.StartTime.TotalMilliseconds
  $end = [double]$timeline.EndTime.TotalMilliseconds
  $position = [double]$timeline.Position.TotalMilliseconds
  $minSeek = [double]$timeline.MinSeekTime.TotalMilliseconds
  $maxSeek = [double]$timeline.MaxSeekTime.TotalMilliseconds
  $valid = ($end -gt $start) -and ($end -gt 0) -and
    -not [double]::IsNaN($start) -and -not [double]::IsNaN($end) -and
    -not [double]::IsInfinity($start) -and -not [double]::IsInfinity($end)
  if ($valid -and $playing) {
    try {
      $lastMs = $timeline.LastUpdatedTime.ToUnixTimeMilliseconds()
      if ($lastMs -gt 0 -and $NowMs -gt $lastMs) {
        $rate = 1.0
        try {
          $rawRate = $PlaybackInfo.PlaybackRate
          if ($null -ne $rawRate -and [double]$rawRate -gt 0) { $rate = [double]$rawRate }
        } catch {}
        $position += ($NowMs - $lastMs) * $rate
      }
    } catch {}
  }
  if ($valid) {
    if ($position -lt $start) { $position = $start }
    if ($position -gt $end) { $position = $end }
  } else {
    $position = 0.0
  }
  $controls = $PlaybackInfo.Controls
  $seekControl = Get-BoolProperty $controls 'IsPlaybackPositionEnabled'
  $seekable = [bool]($valid -and $seekControl)
  return [pscustomobject]@{
    HasProgress = [bool]$valid
    Seekable = $seekable
    PositionMs = [double]$position
    StartMs = [double]$start
    EndMs = [double]$end
    MinSeekMs = [double]$minSeek
    MaxSeekMs = [double]$maxSeek
  }
}

function Get-SessionSnapshot {
  param($Entry, [double]$NowMs, [bool]$RefreshMeta)
  $session = $Entry.Session
  $key = $Entry.Key
  $playback = $session.GetPlaybackInfo()
  $status = [string]$playback.PlaybackStatus
  $controls = $playback.Controls
  $timeline = Get-TimelineState $session $playback $NowMs

  $meta = $null
  if ($script:MetaCache.ContainsKey($key)) { $meta = $script:MetaCache[$key] }
  if ($null -eq $meta -or $RefreshMeta) {
    $fresh = Get-MetadataInfo $session
    if ($null -ne $fresh) {
      $changed = ($null -eq $meta) -or ($meta.Signature -ne $fresh.Signature)
      # Reading the thumbnail is the expensive part of a metadata refresh.
      # Only fetch it when the track changed or when the previous attempt did
      # not produce art (some players publish the thumbnail a moment later);
      # re-reading unchanged artwork every 1.2 s wastes CPU in the poller.
      $needArt = $changed -or ($null -ne $meta -and $null -eq $meta.ArtHash)
      $artBytes = $null
      $artError = $false
      if ($needArt -and $null -ne $fresh.Thumbnail) {
        try {
          $artBytes = Read-Thumbnail $fresh.Thumbnail
        } catch {
          $artError = $true
        }
      }
      $artChanged = $false
      if ($changed) {
        $artHash = $null
        if ($null -ne $meta) { $artHash = $meta.ArtHash }
        if ($null -ne $artBytes) {
          $artHash = Get-BytesHash $artBytes
        } elseif (-not $artError) {
          $artHash = $null
        }
        $meta = [pscustomobject]@{
          Title = $fresh.Title
          Artist = $fresh.Artist
          Album = $fresh.Album
          TrackNumber = $fresh.TrackNumber
          Signature = $fresh.Signature
          ArtHash = $artHash
        }
        $script:MetaCache[$key] = $meta
        $artChanged = $true
      } elseif ($null -ne $artBytes -and $null -eq $meta.ArtHash) {
        // Some players publish metadata first and their thumbnail a moment
        // later. Pick the artwork up without waiting for the next track.
        $meta.ArtHash = Get-BytesHash $artBytes
        $artChanged = $true
      }
      if ($artChanged) {
        Write-ArtEvent $key $meta.ArtHash $artBytes
      }
    }
  } elseif ($null -eq $meta) {
    $meta = [pscustomobject]@{ Title = ''; Artist = ''; Album = ''; TrackNumber = 0; Signature = ''; ArtHash = $null }
  }

  $controlNames = @(
    'IsPlayEnabled', 'IsPauseEnabled', 'IsPlayPauseToggleEnabled',
    'IsNextEnabled', 'IsPreviousEnabled', 'IsStopEnabled',
    'IsFastForwardEnabled', 'IsRewindEnabled',
    'IsShuffleEnabled', 'IsRepeatEnabled',
    'IsPlaybackPositionEnabled'
  )
  $controlMap = [ordered]@{}
  foreach ($name in $controlNames) { $controlMap[$name] = (Get-BoolProperty $controls $name) }
  $shuffleActive = $false
  try { $shuffleActive = [bool]$playback.IsShuffleActive } catch {}
  $repeatMode = ''
  try { $repeatMode = [string]$playback.AutoRepeatMode } catch {}

  return [pscustomobject]@{
    id = $key
    appId = $Entry.AppId
    title = if ($null -ne $meta) { [string]$meta.Title } else { '' }
    artist = if ($null -ne $meta) { [string]$meta.Artist } else { '' }
    album = if ($null -ne $meta) { [string]$meta.Album } else { '' }
    trackNumber = if ($null -ne $meta) { [int]$meta.TrackNumber } else { 0 }
    artHash = if ($null -ne $meta) { $meta.ArtHash } else { $null }
    playbackStatus = $status.ToLowerInvariant()
    playing = [bool]($status -eq 'Playing')
    controls = [pscustomobject]$controlMap
    shuffleActive = $shuffleActive
    repeatMode = $repeatMode
    timeline = $timeline
  }
}

$script:ArtHashCache = @{}

function Write-ArtEvent {
  param([string]$Key, $Hash, [byte[]]$Bytes)
  $previous = $null
  if ($script:ArtHashCache.ContainsKey($Key)) { $previous = $script:ArtHashCache[$Key] }
  if ($previous -eq $Hash) { return }
  $script:ArtHashCache[$Key] = $Hash
  $event = [ordered]@{ type = 'art'; id = $Key; hash = $Hash }
  if ($null -ne $Hash -and $null -ne $Bytes -and $Bytes.Length -gt 0) {
    $event.data = [Convert]::ToBase64String($Bytes)
  }
  Write-JsonLine ([pscustomobject]$event)
}

function Write-JsonLine {
  param($Value)
  [Console]::Out.WriteLine(($Value | ConvertTo-Json -Compress -Depth 12))
  [Console]::Out.Flush()
}

function Write-State {
  param(
    [Parameter(Mandatory = $true)]$Snapshot,
    [Parameter(Mandatory = $true)][string]$Json
  )
  if ($Json -eq $script:LastStateJson) { return }
  $script:LastStateJson = $Json
  [Console]::Out.WriteLine($Json)
  [Console]::Out.Flush()
}

function Invoke-PollLoop {
  $script:Manager = $null
  $script:MetaCache = @{}
  $script:ArtHashCache = @{}
  $script:LastStateJson = ''
  $tick = 0
  $parent = $null
  if ($ParentPid -gt 0) {
    try { $parent = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue } catch {}
  }
  while ($true) {
    if ($null -ne $parent) {
      try { if ($parent.HasExited) { break } } catch { break }
    }
    # Poll fast only while something is actually playing. With no sessions the
    # lock screen only needs to notice a player starting within ~2 s; polling
    # WinRT every 400 ms in that state burns CPU on low-end classroom PCs.
    $nextSleepMs = 2000
    try {
      $manager = Get-Manager
      $entries = @(Get-KeyedSessions $manager)
      $now = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
      $refreshMeta = ($tick % 3) -eq 0
      $sessions = New-Object System.Collections.ArrayList
      $liveKeys = @{}
      foreach ($entry in $entries) {
        try {
          $liveKeys[$entry.Key] = $true
          $snapshot = Get-SessionSnapshot $entry $now $refreshMeta
          [void]$sessions.Add($snapshot)
        } catch {}
      }
      foreach ($key in @($script:MetaCache.Keys)) {
        if (-not $liveKeys.ContainsKey($key)) {
          $script:MetaCache.Remove($key)
          $script:ArtHashCache.Remove($key)
        }
      }
      $currentSession = $null
      try { $currentSession = $manager.GetCurrentSession() } catch {}
      $currentId = $null
      if ($null -ne $currentSession) {
        $currentApp = [string]$currentSession.SourceAppUserModelId
        foreach ($entry in $entries) {
          if ($entry.AppId -eq $currentApp) { $currentId = $entry.Key; break }
        }
      }
      $snapshot = [pscustomobject]@{
        type = 'state'
        sessions = $sessions.ToArray()
        currentId = $currentId
      }
      if ($sessions.Count -gt 0) {
        $nextSleepMs = 1000
        foreach ($item in $sessions) {
          if ($null -ne $item -and [bool]$item.playing) { $nextSleepMs = 400; break }
        }
      }
      $json = $snapshot | ConvertTo-Json -Compress -Depth 12
      Write-State $snapshot $json
    } catch {
      $script:Manager = $null
      try {
        $msg = [pscustomobject]@{ type = 'error'; message = [string]$_.Exception.Message }
        [Console]::Out.WriteLine(($msg | ConvertTo-Json -Compress))
        [Console]::Out.Flush()
      } catch {}
    }
    $tick++
    Start-Sleep -Milliseconds $nextSleepMs
  }
}

function Find-Session {
  param($Manager, [string]$Key)
  $entries = @(Get-KeyedSessions $Manager)
  foreach ($entry in $entries) {
    if ($entry.Key -eq $Key) { return $entry.Session }
  }
  return $null
}

function Invoke-Command {
  param(
    [Parameter(Mandatory = $true)]$Manager,
    [Parameter(Mandatory = $true)]$Command
  )
  $key = [string]$Command.id
  $action = [string]$Command.action
  $token = $null
  try { if ($null -ne $Command.token) { $token = [string]$Command.token } } catch {}
  $session = Find-Session $Manager $key
  if ($null -eq $session) { return [pscustomobject]@{ ok = $false; id = $key; action = $action; token = $token; error = 'session not found' } }
  try {
    $result = $false
    switch ($action) {
      'toggle' {
        $controls = $session.GetPlaybackInfo().Controls
        if ((Get-BoolProperty $controls 'IsPlayPauseToggleEnabled')) {
          $result = Await-WinRt ($session.TryTogglePlayPauseAsync()) ([bool]) 4000
        } else {
          $playing = [string]$session.GetPlaybackInfo().PlaybackStatus -eq 'Playing'
          if ($playing) { $result = Await-WinRt ($session.TryPauseAsync()) ([bool]) 4000 }
          else { $result = Await-WinRt ($session.TryPlayAsync()) ([bool]) 4000 }
        }
      }
      'play' { $result = Await-WinRt ($session.TryPlayAsync()) ([bool]) 4000 }
      'pause' { $result = Await-WinRt ($session.TryPauseAsync()) ([bool]) 4000 }
      'next' { $result = Await-WinRt ($session.TrySkipNextAsync()) ([bool]) 4000 }
      'previous' { $result = Await-WinRt ($session.TrySkipPreviousAsync()) ([bool]) 4000 }
      'seek' {
        $positionMs = [double]$Command.positionMs
        if ([double]::IsNaN($positionMs) -or [double]::IsInfinity($positionMs)) { throw 'invalid position' }
        $ticks = [int64][Math]::Round($positionMs * 10000.0)
        $result = Await-WinRt ($session.TryChangePlaybackPositionAsync($ticks)) ([bool]) 4000
      }
      default { throw "unsupported action: $action" }
    }
    return [pscustomobject]@{ ok = [bool]$result; id = $key; action = $action; token = $token }
  } catch {
    return [pscustomobject]@{ ok = $false; id = $key; action = $action; token = $token; error = [string]$_.Exception.Message }
  }
}

function Invoke-CommandLoop {
  $script:Manager = $null
  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    if (-not $line.Trim()) { continue }
    $reply = $null
    try {
      $command = $line | ConvertFrom-Json
      $manager = Get-Manager
      $reply = Invoke-Command $manager $command
    } catch {
      $action = ''
      $id = ''
      $token = $null
      try {
        if ($null -ne $command) {
          $action = [string]$command.action
          $id = [string]$command.id
          if ($null -ne $command.token) { $token = [string]$command.token }
        }
      } catch {}
      $reply = [pscustomobject]@{ ok = $false; id = $id; action = $action; token = $token; error = [string]$_.Exception.Message }
    }
    Write-JsonLine $reply
  }
}

if ($Mode -eq 'command') {
  Invoke-CommandLoop
} else {
  Invoke-PollLoop
}
