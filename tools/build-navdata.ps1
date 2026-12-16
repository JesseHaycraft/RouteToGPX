<#
.SYNOPSIS
    Builds the compact navigation-data files in /data that the RouteToGPX page loads.

.DESCRIPTION
    Sources (all free to redistribute):
      * FAA NASR 28-day subscription (CSV)  - US fixes, navaids, airports, airways, SIDs, STARs
      * OurAirports (public domain)         - airports and navaids outside the US
      * FlightGear fix.dat / awy.dat (GPL)  - 2013-vintage worldwide fixes and airways, used only
                                              as a last-resort fallback (built with -Fallback)

    Runs on Windows PowerShell 5.1 and PowerShell 7+ (the GitHub Action uses pwsh on Linux).

.EXAMPLE
    ./tools/build-navdata.ps1              # refresh to the current FAA cycle if needed
    ./tools/build-navdata.ps1 -Force       # rebuild even if the cycle has not changed
    ./tools/build-navdata.ps1 -Fallback    # also rebuild the static fallback files
#>
[CmdletBinding()]
param(
    # FAA cycle effective date (yyyy-MM-dd). Default: the cycle in effect 24 hours from now.
    [string]$Cycle,
    [string]$OutDir,
    # Optional folders holding already-downloaded source files (skips the download).
    [string]$NasrDir,          # contains FIX\FIX_BASE.csv, NAV\NAV_BASE.csv, AWY\..., STAR\..., DP\..., APT\...
    [string]$OurAirportsDir,   # contains airports.csv, navaids.csv
    [string]$FlightGearDir,    # contains fix.dat, awy.dat (already gunzipped)
    [switch]$Force,
    [switch]$Fallback
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }

$inv = [Globalization.CultureInfo]::InvariantCulture
$utf8 = New-Object System.Text.UTF8Encoding($false)
if (-not $OutDir) { $OutDir = Join-Path (Split-Path -Parent $PSScriptRoot) 'data' }
if (-not (Test-Path $OutDir)) { New-Item -ItemType Directory -Force $OutDir | Out-Null }

# ---------------------------------------------------------------- helpers

function Get-CycleDate([datetime]$AsOf) {
    # FAA NASR cycles are 28 days apart; 2025-01-23 was a cycle date.
    $epoch = New-Object datetime 2025, 1, 23
    $n = [math]::Floor(($AsOf.Date - $epoch).TotalDays / 28)
    return $epoch.AddDays(28 * $n)
}

function Get-File([string]$Url, [string]$Dest) {
    for ($i = 1; $i -le 5; $i++) {
        try {
            Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $Dest -UserAgent 'Mozilla/5.0 (nav data build script)' -TimeoutSec 300
            return
        } catch {
            if ($i -eq 5) { throw "Download failed: $Url - $($_.Exception.Message)" }
            Start-Sleep -Seconds (10 * $i)
        }
    }
}

function N4([double]$v) { return [math]::Round($v, 4).ToString('0.####', $inv) }
function ToNum([string]$s) { return [double]::Parse($s, $inv) }
function Clean([string]$s) { return (($s -replace '[,;|~\t\r\n]', ' ') -replace '\s+', ' ').Trim() }

function Write-DataFile([string]$Name, $Lines, [switch]$NoSort) {
    $arr = [string[]]@($Lines)
    if (-not $NoSort) { [Array]::Sort($arr, [StringComparer]::Ordinal) }
    [IO.File]::WriteAllText((Join-Path $OutDir $Name), ([string]::Join("`n", $arr) + "`n"), $utf8)
    Write-Host ("  {0,-22} {1,7} lines" -f $Name, $arr.Length)
}

function Add-ToIndex($Index, [string]$Key, $Value) {
    if (-not $Index.ContainsKey($Key)) { $Index[$Key] = New-Object System.Collections.ArrayList }
    [void]$Index[$Key].Add($Value)
}

function Get-Dist2($lat1, $lon1, $lat2, $lon2) {
    # Squared equirectangular distance in "degrees" - only used to rank candidates.
    $dLat = $lat1 - $lat2
    $dLon = ($lon1 - $lon2)
    if ($dLon -gt 180) { $dLon -= 360 } elseif ($dLon -lt -180) { $dLon += 360 }
    $dLon = $dLon * [math]::Cos(($lat1 + $lat2) / 2 * [math]::PI / 180)
    return $dLat * $dLat + $dLon * $dLon
}

$navTypePattern = 'VOR|NDB|TACAN|DME'

# Finds coordinates for a point named in an airway / procedure record.
# Index entries are arrays: @(lat, lon, state).
function Resolve-Point([string]$Id, [string]$Type, [string]$State, $Hint) {
    $isNav = $Type -match $navTypePattern
    $cands = $null
    if ($isNav) { $cands = $script:navIdx[$Id] } else { $cands = $script:fixIdx[$Id] }
    if (-not $cands) { if ($isNav) { $cands = $script:fixIdx[$Id] } else { $cands = $script:navIdx[$Id] } }
    if (-not $cands) { return $null }
    if ($cands.Count -eq 1) { return $cands[0] }
    if ($State) {
        $same = @($cands | Where-Object { $_[2] -eq $State })
        if ($same.Count -eq 1) { return $same[0] }
        if ($same.Count -gt 1) { $cands = $same }
    }
    if ($Hint) {
        $best = $null; $bestD = [double]::MaxValue
        foreach ($c in $cands) {
            $d = Get-Dist2 $c[0] $c[1] $Hint[0] $Hint[1]
            if ($d -lt $bestD) { $bestD = $d; $best = $c }
        }
        return $best
    }
    return $cands[0]
}

# ---------------------------------------------------------------- cycle check

if ($Cycle) { $cycleDate = [datetime]::ParseExact($Cycle, 'yyyy-MM-dd', $inv) }
else { $cycleDate = Get-CycleDate ([datetime]::UtcNow.AddHours(24)) }
$cycleText = $cycleDate.ToString('yyyy-MM-dd', $inv)

$metaPath = Join-Path $OutDir 'meta.json'
if ((Test-Path $metaPath) -and -not $Force -and -not $Fallback) {
    try {
        $old = Get-Content $metaPath -Raw | ConvertFrom-Json
        if ($old.cycle -eq $cycleText) {
            Write-Host "Nav data is already at cycle $cycleText - nothing to do (use -Force to rebuild)."
            return
        }
    } catch { }
}

$tmp = Join-Path ([IO.Path]::GetTempPath()) ("routetogpx-build-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $tmp | Out-Null

try {
    # ------------------------------------------------------------ download

    if (-not $NasrDir) {
        Write-Host "Downloading FAA NASR cycle $cycleText ..."
        $NasrDir = Join-Path $tmp 'nasr'
        New-Item -ItemType Directory -Force $NasrDir | Out-Null
        $prefix = $cycleDate.ToString('dd_MMM_yyyy', $inv)
        foreach ($n in 'FIX', 'NAV', 'AWY', 'STAR', 'DP', 'APT') {
            $zip = Join-Path $NasrDir "$n.zip"
            Get-File "https://nfdc.faa.gov/webContent/28DaySub/extra/${prefix}_${n}_CSV.zip" $zip
            Expand-Archive -Path $zip -DestinationPath (Join-Path $NasrDir $n) -Force
        }
    }
    if (-not $OurAirportsDir) {
        Write-Host "Downloading OurAirports ..."
        $OurAirportsDir = Join-Path $tmp 'oa'
        New-Item -ItemType Directory -Force $OurAirportsDir | Out-Null
        foreach ($n in 'airports', 'navaids') {
            Get-File "https://davidmegginson.github.io/ourairports-data/$n.csv" (Join-Path $OurAirportsDir "$n.csv")
        }
    }

    function Get-NasrCsv([string]$Group, [string]$File) {
        return Import-Csv (Join-Path (Join-Path $NasrDir $Group) $File) -Encoding UTF8
    }

    Write-Host "Building data files in $OutDir"

    # ------------------------------------------------------------ fixes (FAA)

    $script:fixIdx = @{}
    $fixLines = New-Object 'System.Collections.Generic.HashSet[string]'
    foreach ($r in (Get-NasrCsv 'FIX' 'FIX_BASE.csv')) {
        $id = $r.FIX_ID.Trim()
        if (-not $id -or $id -match '[^A-Z0-9]') { continue }
        $lat = ToNum $r.LAT_DECIMAL; $lon = ToNum $r.LONG_DECIMAL
        Add-ToIndex $script:fixIdx $id @($lat, $lon, $r.STATE_CODE)
        [void]$fixLines.Add("$id,$(N4 $lat),$(N4 $lon)")
    }
    Write-DataFile 'fixes.txt' $fixLines

    # ------------------------------------------------------------ navaids (FAA + OurAirports)

    $script:navIdx = @{}
    $navLines = New-Object 'System.Collections.Generic.HashSet[string]'
    $navTypes = @{ 'VOR' = 1; 'VORTAC' = 1; 'VOR/DME' = 1; 'NDB' = 1; 'NDB/DME' = 1; 'TACAN' = 1; 'DME' = 1 }
    foreach ($r in (Get-NasrCsv 'NAV' 'NAV_BASE.csv')) {
        if (-not $navTypes.ContainsKey($r.NAV_TYPE) -or $r.NAV_STATUS -eq 'SHUTDOWN') { continue }
        $id = $r.NAV_ID.Trim()
        if (-not $id -or $id -match '[^A-Z0-9]') { continue }
        $lat = ToNum $r.LAT_DECIMAL; $lon = ToNum $r.LONG_DECIMAL
        $mv = ''
        if ($r.MAG_VARN) {
            $m = ToNum $r.MAG_VARN
            if ($r.MAG_VARN_HEMIS -eq 'W') { $m = - $m }
            $mv = $m.ToString('0.#', $inv)
        }
        Add-ToIndex $script:navIdx $id @($lat, $lon, $r.STATE_CODE)
        [void]$navLines.Add("$id,$(N4 $lat),$(N4 $lon),$($r.NAV_TYPE),$(Clean $r.NAME),$mv,F")
    }
    $oaNavTypes = @{ 'VOR' = 'VOR'; 'VORTAC' = 'VORTAC'; 'VOR-DME' = 'VOR/DME'; 'NDB' = 'NDB'; 'NDB-DME' = 'NDB/DME'; 'TACAN' = 'TACAN'; 'DME' = 'DME' }
    foreach ($r in (Import-Csv (Join-Path $OurAirportsDir 'navaids.csv') -Encoding UTF8)) {
        if ($r.iso_country -eq 'US' -or -not $oaNavTypes.ContainsKey($r.type)) { continue }
        $id = $r.ident.Trim().ToUpperInvariant()
        if (-not $id -or $id -match '[^A-Z0-9]' -or -not $r.latitude_deg -or -not $r.longitude_deg) { continue }
        $lat = ToNum $r.latitude_deg; $lon = ToNum $r.longitude_deg
        $dup = $false
        if ($script:navIdx.ContainsKey($id)) {
            foreach ($c in $script:navIdx[$id]) { if ((Get-Dist2 $c[0] $c[1] $lat $lon) -lt 0.09) { $dup = $true; break } }
        }
        if ($dup) { continue }
        $mv = ''
        if ($r.magnetic_variation_deg) { $mv = (ToNum $r.magnetic_variation_deg).ToString('0.#', $inv) }
        [void]$navLines.Add("$id,$(N4 $lat),$(N4 $lon),$($oaNavTypes[$r.type]),$(Clean $r.name),$mv,O")
    }
    Write-DataFile 'navaids.txt' $navLines

    # ------------------------------------------------------------ airports (FAA + OurAirports)

    $aptIdx = @{}
    $faaIcao = New-Object 'System.Collections.Generic.HashSet[string]'
    $aptLines = New-Object 'System.Collections.Generic.HashSet[string]'
    foreach ($r in (Get-NasrCsv 'APT' 'APT_BASE.csv')) {
        if ($r.ARPT_STATUS -ne 'O') { continue }
        if ($r.SITE_TYPE_CODE -ne 'A' -and -not $r.ICAO_ID) { continue }
        $lid = $r.ARPT_ID.Trim(); $icao = $r.ICAO_ID.Trim()
        if (-not $lid) { continue }
        $lat = ToNum $r.LAT_DECIMAL; $lon = ToNum $r.LONG_DECIMAL
        $aptIdx[$lid] = @($lat, $lon)
        if ($icao) { [void]$faaIcao.Add($icao) }
        [void]$aptLines.Add("$icao,$lid,$(N4 $lat),$(N4 $lon),$(Clean $r.ARPT_NAME),F")
    }
    foreach ($r in (Import-Csv (Join-Path $OurAirportsDir 'airports.csv') -Encoding UTF8)) {
        if ($r.iso_country -eq 'US') { continue }
        $t = $r.type
        if ($t -ne 'large_airport' -and $t -ne 'medium_airport' -and -not ($t -eq 'small_airport' -and $r.icao_code)) { continue }
        $icao = ''
        foreach ($c in $r.icao_code, $r.gps_code, $r.ident) { if ($c -cmatch '^[A-Z]{4}$') { $icao = $c; break } }
        $alt = ''
        if ($r.iata_code -cmatch '^[A-Z0-9]{3}$') { $alt = $r.iata_code }
        if (-not $icao -and -not $alt) { continue }
        if ($icao -and $faaIcao.Contains($icao)) { continue }
        if (-not $r.latitude_deg -or -not $r.longitude_deg) { continue }
        [void]$aptLines.Add("$icao,$alt,$(N4 (ToNum $r.latitude_deg)),$(N4 (ToNum $r.longitude_deg)),$(Clean $r.name),O")
    }
    Write-DataFile 'airports.txt' $aptLines

    # ------------------------------------------------------------ airways (FAA)

    $awyGroups = @{}
    $awyOrder = New-Object System.Collections.ArrayList
    foreach ($r in (Get-NasrCsv 'AWY' 'AWY_SEG_ALT.csv')) {
        $key = "$($r.AWY_ID)|$($r.AWY_LOCATION)"
        if (-not $awyGroups.ContainsKey($key)) { [void]$awyOrder.Add($key) }
        Add-ToIndex $awyGroups $key $r
    }
    $awyLines = New-Object System.Collections.ArrayList
    $awySkipped = 0
    foreach ($key in $awyOrder) {
        $rows = @($awyGroups[$key] | Sort-Object { [int]$_.POINT_SEQ })
        $pts = New-Object System.Collections.ArrayList
        $prev = $null
        foreach ($r in $rows) {
            $id = $r.FROM_POINT.Trim()
            $p = Resolve-Point $id $r.FROM_PT_TYPE.Trim() $r.STATE_CODE $prev
            if (-not $p) { $awySkipped++; continue }   # border crossings etc. have no fix record
            [void]$pts.Add("$id,$(N4 $p[0]),$(N4 $p[1])")
            $prev = $p
        }
        if ($pts.Count -ge 2) { [void]$awyLines.Add(($key.Split('|')[0]) + '|' + ($pts -join ';')) }
    }
    Write-DataFile 'airways.txt' $awyLines
    Write-Host "    ($awySkipped airway points without coordinates skipped)"

    # ------------------------------------------------------------ SIDs and STARs (FAA)

    function Build-Procedures([string]$Kind, $BaseRows, $RouteRows, [string]$CodeProp) {
        $served = @{}
        foreach ($b in $BaseRows) { $served[$b.$CodeProp] = (Clean $b.SERVED_ARPT) }
        $byProc = @{}
        $procOrder = New-Object System.Collections.ArrayList
        foreach ($r in $RouteRows) {
            $code = $r.$CodeProp
            if (-not $byProc.ContainsKey($code)) { [void]$procOrder.Add($code) }
            Add-ToIndex $byProc $code $r
        }
        $out = New-Object System.Collections.ArrayList
        foreach ($code in $procOrder) {
            # STAR codes look like SIE.CAMRN5 (transition.NAME), DP codes like DEEZZ6.DEEZZ (NAME.fix)
            $name = $null
            if ($Kind -eq 'S') { if ($code -match '^[A-Z0-9]+\.([A-Z]+\d)$') { $name = $Matches[1] } }
            else { if ($code -match '^([A-Z]+\d)\.[A-Z0-9]+$') { $name = $Matches[1] } }
            if (-not $name) { continue }
            $apts = $served[$code]
            $hint = $null
            if ($apts) { $first = $apts.Split(' ')[0]; if ($aptIdx.ContainsKey($first)) { $hint = $aptIdx[$first] } }

            $routes = @{}
            $routeOrder = New-Object System.Collections.ArrayList
            foreach ($r in $byProc[$code]) {
                $rk = "$($r.ROUTE_PORTION_TYPE)|$($r.ROUTE_NAME)|$($r.BODY_SEQ)|$($r.TRANSITION_COMPUTER_CODE)"
                if (-not $routes.ContainsKey($rk)) { [void]$routeOrder.Add($rk) }
                Add-ToIndex $routes $rk $r
            }
            $fields = New-Object System.Collections.ArrayList
            foreach ($rk in $routeOrder) {
                $rows = @($routes[$rk] | Sort-Object { [int]$_.POINT_SEQ })
                $pts = New-Object System.Collections.ArrayList
                $prev = $hint
                foreach ($r in $rows) {
                    $id = $r.POINT.Trim()
                    $p = Resolve-Point $id $r.POINT_TYPE.Trim() '' $prev
                    if (-not $p) { continue }
                    [void]$pts.Add("$id,$(N4 $p[0]),$(N4 $p[1])")
                    $prev = $p
                }
                if ($pts.Count -eq 0) { continue }
                $tag = 'T'
                if ($rows[0].ROUTE_PORTION_TYPE -eq 'BODY') { $tag = 'B' }
                $assoc = (Clean ($rows[0].ARPT_RWY_ASSOC -replace ',', ' '))
                [void]$fields.Add("$tag~$assoc~" + ($pts -join ';'))
            }
            if ($fields.Count -eq 0) { continue }
            [void]$out.Add((@($Kind, $name, $apts) + $fields) -join "`t")
        }
        return $out
    }

    $procLines = New-Object System.Collections.ArrayList
    $procLines.AddRange(@(Build-Procedures 'S' (Get-NasrCsv 'STAR' 'STAR_BASE.csv') (Get-NasrCsv 'STAR' 'STAR_RTE.csv') 'STAR_COMPUTER_CODE'))
    $procLines.AddRange(@(Build-Procedures 'D' (Get-NasrCsv 'DP' 'DP_BASE.csv') (Get-NasrCsv 'DP' 'DP_RTE.csv') 'DP_COMPUTER_CODE'))
    Write-DataFile 'procedures.txt' $procLines

    # ------------------------------------------------------------ fallback (FlightGear, static)

    if ($Fallback) {
        if (-not $FlightGearDir) {
            Write-Host "Downloading FlightGear fix/awy data ..."
            $FlightGearDir = Join-Path $tmp 'fg'
            New-Item -ItemType Directory -Force $FlightGearDir | Out-Null
            foreach ($n in 'fix', 'awy') {
                $gzPath = Join-Path $FlightGearDir "$n.dat.gz"
                Get-File "https://gitlab.com/flightgear/fgdata/-/raw/next/Navaids/$n.dat.gz" $gzPath
                $in = [IO.File]::OpenRead($gzPath)
                $gz = New-Object IO.Compression.GzipStream($in, [IO.Compression.CompressionMode]::Decompress)
                $outStream = [IO.File]::Create((Join-Path $FlightGearDir "$n.dat"))
                $gz.CopyTo($outStream); $outStream.Close(); $gz.Close(); $in.Close()
            }
        }
        $ws = [char[]]@(' ', "`t")
        $opt = [StringSplitOptions]::RemoveEmptyEntries

        $fbFix = New-Object 'System.Collections.Generic.HashSet[string]'
        foreach ($line in [IO.File]::ReadLines((Join-Path $FlightGearDir 'fix.dat'))) {
            $p = $line.Split($ws, $opt)
            if ($p.Length -ne 3 -or $p[2] -cnotmatch '^[A-Z]{3,5}$' -or $p[0] -notmatch '^-?\d+(\.\d+)?$') { continue }
            [void]$fbFix.Add("$($p[2]),$(N4 (ToNum $p[0])),$(N4 (ToNum $p[1]))")
        }
        Write-DataFile 'fallback-fixes.txt' $fbFix

        # awy.dat is a bag of segments; stitch each airway's segments into chains.
        $segs = @{}
        foreach ($line in [IO.File]::ReadLines((Join-Path $FlightGearDir 'awy.dat'))) {
            $p = $line.Split($ws, $opt)
            if ($p.Length -lt 10 -or $p[1] -notmatch '^-?\d+(\.\d+)?$' -or $p[4] -notmatch '^-?\d+(\.\d+)?$') { continue }   # header / footer lines
            $a = "$($p[0]),$(N4 (ToNum $p[1])),$(N4 (ToNum $p[2]))"
            $b = "$($p[3]),$(N4 (ToNum $p[4])),$(N4 (ToNum $p[5]))"
            foreach ($nm in $p[9].Split('-')) { if ($nm) { Add-ToIndex $segs $nm @($a, $b) } }
        }
        $fbAwy = New-Object System.Collections.ArrayList
        foreach ($nm in $segs.Keys) {
            $edges = $segs[$nm]
            $adj = @{}
            for ($i = 0; $i -lt $edges.Count; $i++) { Add-ToIndex $adj $edges[$i][0] $i; Add-ToIndex $adj $edges[$i][1] $i }
            $used = New-Object bool[] $edges.Count
            $nodes = [string[]]@($adj.Keys); [Array]::Sort($nodes, [StringComparer]::Ordinal)
            $starts = @($nodes | Where-Object { $adj[$_].Count -ne 2 }) + $nodes   # line ends / junctions first, then loops
            foreach ($s in $starts) {
                foreach ($first in @($adj[$s])) {
                    if ($used[$first]) { continue }
                    $chain = New-Object System.Collections.ArrayList
                    [void]$chain.Add($s)
                    $cur = $s; $e = $first
                    while ($true) {
                        $used[$e] = $true
                        if ($edges[$e][0] -eq $cur) { $cur = $edges[$e][1] } else { $cur = $edges[$e][0] }
                        [void]$chain.Add($cur)
                        if ($adj[$cur].Count -ne 2) { break }
                        $next = -1
                        foreach ($x in $adj[$cur]) { if (-not $used[$x]) { $next = $x; break } }
                        if ($next -lt 0) { break }
                        $e = $next
                    }
                    [void]$fbAwy.Add("$nm|" + ($chain -join ';'))
                }
            }
        }
        Write-DataFile 'fallback-airways.txt' $fbAwy
    }

    # ------------------------------------------------------------ meta

    $meta = '{"cycle":"' + $cycleText + '","built":"' + [datetime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ', $inv) + '"}'
    [IO.File]::WriteAllText($metaPath, $meta + "`n", $utf8)
    Write-Host "Done. Nav data cycle $cycleText."
}
finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
