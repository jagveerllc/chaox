using System.Buffers.Binary;
using System.IO.Compression;
using System.Text;

namespace Chaox.Api.IntegrationTests.TestSupport;

/// <summary>Small PNG images for the thumbnail tests: real ones (a browser decodes them) of any size, one colour.</summary>
public static class TestPng
{
    /// <summary>A <paramref name="width"/> x <paramref name="height"/> RGB PNG filled with one colour.</summary>
    public static byte[] Create(int width, int height, byte red = 0x7c, byte green = 0x3a, byte blue = 0xed)
    {
        using var png = new MemoryStream();
        png.Write([0x89, (byte)'P', (byte)'N', (byte)'G', 0x0D, 0x0A, 0x1A, 0x0A]);
        var header = new byte[13];
        BinaryPrimitives.WriteUInt32BigEndian(header.AsSpan(0), (uint)width);
        BinaryPrimitives.WriteUInt32BigEndian(header.AsSpan(4), (uint)height);
        header[8] = 8; // bit depth
        header[9] = 2; // RGB
        Chunk(png, "IHDR", header);

        using var raw = new MemoryStream();
        var row = new byte[1 + 3 * width];
        for (var x = 0; x < width; x++)
        {
            row[1 + 3 * x] = red;
            row[2 + 3 * x] = green;
            row[3 + 3 * x] = blue;
        }
        for (var y = 0; y < height; y++)
            raw.Write(row);
        using var compressed = new MemoryStream();
        using (var zlib = new ZLibStream(compressed, CompressionLevel.Fastest, leaveOpen: true))
            zlib.Write(raw.ToArray());
        Chunk(png, "IDAT", compressed.ToArray());
        Chunk(png, "IEND", []);
        return png.ToArray();
    }

    /// <summary>Random bytes after a PNG's header, so it compresses badly: a PNG of about <paramref name="bytes"/> bytes.</summary>
    public static byte[] Noise(int bytes)
    {
        var png = Create(16, 16);
        var noise = new byte[bytes - png.Length];
        new Random(1).NextBytes(noise);
        using var stream = new MemoryStream();
        stream.Write(png.AsSpan(0, png.Length - 12));
        Chunk(stream, "tEXt", noise[..^12]);
        stream.Write(png.AsSpan(png.Length - 12));
        return stream.ToArray();
    }

    private static void Chunk(Stream png, string type, byte[] data)
    {
        Span<byte> length = stackalloc byte[4];
        BinaryPrimitives.WriteUInt32BigEndian(length, (uint)data.Length);
        png.Write(length);
        var typed = Encoding.ASCII.GetBytes(type).Concat(data).ToArray();
        png.Write(typed);
        Span<byte> crc = stackalloc byte[4];
        BinaryPrimitives.WriteUInt32BigEndian(crc, Crc32(typed));
        png.Write(crc);
    }

    private static uint Crc32(byte[] bytes)
    {
        var crc = 0xFFFFFFFFu;
        foreach (var b in bytes)
        {
            crc ^= b;
            for (var k = 0; k < 8; k++)
                crc = (crc & 1) != 0 ? 0xEDB88320u ^ (crc >> 1) : crc >> 1;
        }
        return crc ^ 0xFFFFFFFFu;
    }
}
