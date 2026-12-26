using System.Buffers.Binary;
using Chaox.Application.Simulations.Thumbnails;
using Xunit;

namespace Chaox.Application.Tests.Simulations;

/// <summary>What a thumbnail must be before it is stored: a PNG, its IHDR first and within the size cap, IEND last.</summary>
public class ThumbnailPngTests
{
    private static readonly byte[] Signature = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
    private static readonly byte[] End = [0, 0, 0, 0, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82];

    /// <summary>A PNG's frame: the signature, an IHDR of this size (CRC not checked), any chunks, IEND.</summary>
    private static byte[] Png(uint width, uint height, byte[]? middle = null, string type = "IHDR")
    {
        var header = new byte[25];
        BinaryPrimitives.WriteUInt32BigEndian(header, 13);
        System.Text.Encoding.ASCII.GetBytes(type).CopyTo(header, 4);
        BinaryPrimitives.WriteUInt32BigEndian(header.AsSpan(8), width);
        BinaryPrimitives.WriteUInt32BigEndian(header.AsSpan(12), height);
        header[16] = 8;
        header[17] = 6;
        return [.. Signature, .. header, .. middle ?? [], .. End];
    }

    [Theory]
    [InlineData(1u, 1u)]
    [InlineData(640u, 400u)]
    [InlineData(1280u, 800u)]
    public void APngWithinTheCap_Passes(uint width, uint height)
    {
        Assert.Equal(((int)width, (int)height), ThumbnailPng.Check(Png(width, height, [1, 2, 3])));
    }

    [Theory]
    [InlineData(1281u, 800u)]
    [InlineData(1280u, 801u)]
    [InlineData(0u, 10u)]
    [InlineData(10u, 0u)]
    [InlineData(uint.MaxValue, 1u)]
    public void DimensionsOutsideTheCap_AreRefused(uint width, uint height)
    {
        var error = Assert.Throws<InvalidThumbnailException>(() => ThumbnailPng.Check(Png(width, height)));
        Assert.Contains("1280 x 800", error.Message);
        Assert.Equal("invalid-thumbnail", error.Code);
        Assert.Equal(400, error.Status);
    }

    [Fact]
    public void AnythingElse_IsRefused()
    {
        var png = Png(10, 10);
        var gif = "GIF89a"u8.ToArray().Concat(new byte[60]).ToArray();
        var html = "<html><script>alert(1)</script></html>                         "u8.ToArray();
        var cut = png[..^12].Concat(new byte[12]).ToArray();
        var notHeaderFirst = Png(10, 10, type: "tEXt");
        var tooShort = png[..40];
        var wrongSignature = png.ToArray();
        wrongSignature[1] = (byte)'p';

        foreach (var bytes in new[] { gif, html, cut, notHeaderFirst, tooShort, wrongSignature, [] })
            Assert.Throws<InvalidThumbnailException>(() => ThumbnailPng.Check(bytes));
    }
}
