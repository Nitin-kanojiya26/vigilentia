Add-Type -AssemblyName System.Drawing

function Create-Logo([int]$size, [string]$outPath) {
    $bmp = New-Object System.Drawing.Bitmap($size, $size)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.Clear([System.Drawing.Color]::FromArgb(0, 0, 0, 0))

    $scale = $size / 512.0

    # Background rounded rectangle
    $rectBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 12, 12, 15))
    $rectPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 39, 39, 42), [float](8 * $scale))
    
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $arcRadius = [float](100 * $scale)
    $margin = [float](20 * $scale)
    $w = [float]($size - 2 * $margin)
    
    $path.AddArc($margin, $margin, $arcRadius, $arcRadius, 180, 90)
    $path.AddArc($margin + $w - $arcRadius, $margin, $arcRadius, $arcRadius, 270, 90)
    $path.AddArc($margin + $w - $arcRadius, $margin + $w - $arcRadius, $arcRadius, $arcRadius, 0, 90)
    $path.AddArc($margin, $margin + $w - $arcRadius, $arcRadius, $arcRadius, 90, 90)
    $path.CloseFigure()

    $g.FillPath($rectBrush, $path)
    $g.DrawPath($rectPen, $path)

    # Ambient Glow
    $glowBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(40, 16, 185, 129))
    $g.FillEllipse($glowBrush, [float]((256 - 140) * $scale), [float]((256 - 140) * $scale), [float](280 * $scale), [float](280 * $scale))

    # Outer 'V' Branch
    $vPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 230, 230, 235), [float](28 * $scale))
    $vPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $vPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $vPen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round

    $vPath = New-Object System.Drawing.Drawing2D.GraphicsPath
    $vPath.AddLine([float](164 * $scale), [float](150 * $scale), [float](164 * $scale), [float](280 * $scale))
    $vPath.AddBezier([float](164 * $scale), [float](280 * $scale), [float](170 * $scale), [float](385 * $scale), [float](256 * $scale), [float](390 * $scale), [float](256 * $scale), [float](390 * $scale))
    $vPath.AddBezier([float](256 * $scale), [float](390 * $scale), [float](342 * $scale), [float](385 * $scale), [float](348 * $scale), [float](280 * $scale), [float](348 * $scale), [float](280 * $scale))
    $vPath.AddLine([float](348 * $scale), [float](280 * $scale), [float](348 * $scale), [float](210 * $scale))
    $g.DrawPath($vPen, $vPath)

    # Center Merge Line (Emerald Gradient)
    $centerPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 16, 185, 129), [float](22 * $scale))
    $centerPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $centerPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $g.DrawLine($centerPen, [float](256 * $scale), [float](220 * $scale), [float](256 * $scale), [float](385 * $scale))

    # Top Left Git Node
    $nodeLeftBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 10, 10, 12))
    $nodeLeftPen = New-Object System.Drawing.Pen([System.Drawing.Color]::White, [float](16 * $scale))
    $g.FillEllipse($nodeLeftBrush, [float]((164 - 28) * $scale), [float]((150 - 28) * $scale), [float](56 * $scale), [float](56 * $scale))
    $g.DrawEllipse($nodeLeftPen, [float]((164 - 28) * $scale), [float]((150 - 28) * $scale), [float](56 * $scale), [float](56 * $scale))

    # Top Right Git Node
    $nodeRightPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 16, 185, 129), [float](14 * $scale))
    $g.FillEllipse($nodeLeftBrush, [float]((348 - 26) * $scale), [float]((210 - 26) * $scale), [float](52 * $scale), [float](52 * $scale))
    $g.DrawEllipse($nodeRightPen, [float]((348 - 26) * $scale), [float]((210 - 26) * $scale), [float](52 * $scale), [float](52 * $scale))

    # Center Sentinel Eye
    $eyeGlowBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 16, 185, 129))
    $eyeCenterBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
    $g.FillEllipse($eyeGlowBrush, [float]((256 - 30) * $scale), [float]((250 - 30) * $scale), [float](60 * $scale), [float](60 * $scale))
    $g.FillEllipse($eyeCenterBrush, [float]((256 - 12) * $scale), [float]((250 - 12) * $scale), [float](24 * $scale), [float](24 * $scale))

    $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose()
    $bmp.Dispose()
}

# Create Social Open Graph Banner (1200 x 630)
function Create-OGBanner([string]$outPath) {
    $width = 1200
    $height = 630
    $bmp = New-Object System.Drawing.Bitmap($width, $height)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit

    # Dark gradient background
    $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        (New-Object System.Drawing.Point(0, 0)),
        (New-Object System.Drawing.Point($width, $height)),
        [System.Drawing.Color]::FromArgb(255, 12, 12, 16),
        [System.Drawing.Color]::FromArgb(255, 3, 3, 5)
    )
    $g.FillRectangle($bgBrush, 0, 0, $width, $height)

    # Ambient emerald glow in top right & center
    $radialBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(20, 16, 185, 129))
    $g.FillEllipse($radialBrush, 750, 40, 500, 500)
    $radialBrush2 = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(25, 56, 189, 248))
    $g.FillEllipse($radialBrush2, -100, 300, 450, 450)

    # Subtle outer grid border
    $borderPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 35, 35, 42), 2)
    $g.DrawRectangle($borderPen, 24, 24, $width - 48, $height - 48)

    # Draw Vigilentia Logo Icon on the left
    $logoBmp = New-Object System.Drawing.Bitmap('public\logo.png')
    $g.DrawImage($logoBmp, 90, 165, 300, 300)
    $logoBmp.Dispose()

    # Typography
    $titleFont = New-Object System.Drawing.Font('Arial', 54, [System.Drawing.FontStyle]::Bold)
    $subFont = New-Object System.Drawing.Font('Arial', 24, [System.Drawing.FontStyle]::Regular)
    $badgeFont = New-Object System.Drawing.Font('Arial', 14, [System.Drawing.FontStyle]::Bold)

    $whiteBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
    $grayBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 161, 161, 170))
    $emeraldBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 52, 211, 153))

    # Top Tag
    $g.DrawString('GITHUB APP  •  AI CODE REVIEWER', $badgeFont, $emeraldBrush, 430, 180)

    # Title
    $g.DrawString('Vigilentia', $titleFont, $whiteBrush, 426, 215)

    # Subtitle
    $g.DrawString('Autonomous AI Code Reviewer for GitHub PRs.', $subFont, $whiteBrush, 430, 300)
    
    $descFont = New-Object System.Drawing.Font('Arial', 17, [System.Drawing.FontStyle]::Regular)
    $g.DrawString('Line-accurate comments  •  pgvector RAG  •  AES-256-GCM BYOK', $descFont, $grayBrush, 430, 355)

    # Feature pills at the bottom
    function Draw-Pill([float]$x, [float]$y, [string]$text) {
        $pillBg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 20, 20, 25))
        $pillPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 45, 45, 55), 1)
        $g.FillRectangle($pillBg, $x, $y, 200, 42)
        $g.DrawRectangle($pillPen, $x, $y, 200, 42)
        $pFont = New-Object System.Drawing.Font('Arial', 13, [System.Drawing.FontStyle]::Regular)
        $g.DrawString($text, $pFont, [System.Drawing.Brushes]::White, $x + 14, $y + 12)
    }

    Draw-Pill 430 430 '⚡ Sub-15ms Webhook'
    Draw-Pill 650 430 '🔒 Zero Code Stored'
    Draw-Pill 870 430 '🎯 126 Vitest Tests'

    $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose()
    $bmp.Dispose()
}

Create-Logo 512 'public\logo.png'
Create-Logo 180 'public\apple-touch-icon.png'
Create-Logo 32 'public\favicon.png'
Create-OGBanner 'public\og-image.png'

# Also create standard favicon.ico from 32x32 bitmap
$iconBmp = New-Object System.Drawing.Bitmap('public\favicon.png')
$hIcon = $iconBmp.GetHicon()
$icon = [System.Drawing.Icon]::FromHandle($hIcon)
$fs = New-Object System.IO.FileStream('public\favicon.ico', [System.IO.FileMode]::Create)
$icon.Save($fs)
$fs.Close()
$iconBmp.Dispose()

Write-Host 'Generated logo.png, apple-touch-icon.png, favicon.png, favicon.ico, and og-image.png successfully!'

