// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI;
using Microsoft.UI.Xaml.Media.Imaging;
using Microsoft.Windows.Storage.Pickers;
using Windows.Graphics.Imaging;
using Windows.Storage.Streams;

namespace SilentSuite;

internal static class Photos
{
    private const uint LargestSide = 256; // As the web app stores them.

    // Null if the user chose none. Throws anything for a file that is no picture or too large a one.
    public static async Task<byte[]?> Pick(WindowId window)
    {
        var picker = new FileOpenPicker(window)
        {
            SuggestedStartLocation = PickerLocationId.PicturesLibrary,
            ViewMode = PickerViewMode.Thumbnail,
        };
        foreach (var type in new[] { ".jpg", ".jpeg", ".png", ".gif", ".bmp", ".webp", ".heic" }) picker.FileTypeFilter.Add(type);
        if (await picker.PickSingleFileAsync() is not { } picked) return null;
        using var file = File.OpenRead(picked.Path);
        return await Scale(file);
    }

    // The photo of a card as one for another card. Null if there is none that can be read.
    public static async Task<byte[]?> Copy(byte[]? stored)
    {
        if (stored is null) return null;
        try
        {
            using var stream = new MemoryStream(stored);
            return await Scale(stream);
        }
        catch (Exception)
        {
            return null;
        }
    }

    // The new file has only the pixels, not the place and time a camera may have stored.
    private static async Task<byte[]> Scale(Stream file)
    {
        var decoder = await BitmapDecoder.CreateAsync(file.AsRandomAccessStream());
        var scale = Math.Min(1, LargestSide / (double)Math.Max(decoder.PixelWidth, decoder.PixelHeight));
        var size = new BitmapTransform
        {
            ScaledWidth = (uint)Math.Max(1, Math.Round(decoder.PixelWidth * scale)),
            ScaledHeight = (uint)Math.Max(1, Math.Round(decoder.PixelHeight * scale)),
            InterpolationMode = BitmapInterpolationMode.Fant,
        };
        using var bitmap = await decoder.GetSoftwareBitmapAsync(
            BitmapPixelFormat.Bgra8, BitmapAlphaMode.Ignore, size, ExifOrientationMode.RespectExifOrientation,
            ColorManagementMode.ColorManageToSRgb);
        using var jpeg = new InMemoryRandomAccessStream();
        var encoder = await BitmapEncoder.CreateAsync(BitmapEncoder.JpegEncoderId, jpeg);
        encoder.SetSoftwareBitmap(bitmap);
        await encoder.FlushAsync();
        jpeg.Seek(0);
        var bytes = new byte[jpeg.Size];
        await jpeg.AsStreamForRead().ReadExactlyAsync(bytes);
        return bytes;
    }

    // Null if Windows cannot read it.
    public static async Task<BitmapImage?> Show(byte[] bytes)
    {
        var image = new BitmapImage { DecodePixelWidth = 160 };
        try
        {
            using var stream = new MemoryStream(bytes);
            await image.SetSourceAsync(stream.AsRandomAccessStream());
            return image;
        }
        catch (Exception)
        {
            return null;
        }
    }
}
