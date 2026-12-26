namespace Chaox.Application.Common;

/// <summary>
/// A temporary file for what is too large for memory. Only this process's user can read it, and it is deleted when the
/// stream is disposed. The disk is small and everyone's, so a route that fills one has an at-once limit.
/// </summary>
public static class TempFile
{
    public static FileStream Create()
    {
        var options = new FileStreamOptions
        {
            Mode = FileMode.CreateNew,
            Access = FileAccess.ReadWrite,
            Share = FileShare.None,
            BufferSize = 64 * 1024,
            Options = FileOptions.DeleteOnClose | FileOptions.Asynchronous
        };
        if (!OperatingSystem.IsWindows())
            options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        return new FileStream(Path.Combine(Path.GetTempPath(), "chaox-" + Guid.NewGuid().ToString("N")), options);
    }
}
