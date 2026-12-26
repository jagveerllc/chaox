using Chaox.Application.Storage;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;

namespace Chaox.Infrastructure.Storage;

public static class StorageServiceCollectionExtensions
{
    /// <summary>
    /// Registers <see cref="StorageOptions"/> and the <see cref="IObjectStorage"/> for <c>Storage:Provider</c>:
    /// <see cref="GcsObjectStorage"/> (the default) or <see cref="S3ObjectStorage"/>. See
    /// <see cref="StorageOptionsValidator"/> for what fails startup.
    /// </summary>
    public static IServiceCollection AddChaoxStorage(this IServiceCollection services, IConfiguration configuration)
    {
        var section = configuration.GetSection(StorageOptions.SectionName);
        var storage = section.Get<StorageOptions>() ?? new StorageOptions();
        var providerChosen = !string.IsNullOrWhiteSpace(section[nameof(StorageOptions.Provider)]);

        services.AddOptions<StorageOptions>().Bind(section).ValidateOnStart();
        services.AddSingleton<IValidateOptions<StorageOptions>>(new StorageOptionsValidator(providerChosen));
        services.AddScoped<IStorageUse, StorageUse>().AddScoped<WorkspaceStorage>().AddScoped<FileDownloads>();

        switch (storage.Provider)
        {
            case StorageProvider.Gcs:
                services.AddSingleton<IObjectStorage, GcsObjectStorage>();
                break;
            case StorageProvider.S3:
                services.AddSingleton<IObjectStorage, S3ObjectStorage>();
                break;
            default:
                throw new InvalidOperationException($"Unsupported Storage:Provider '{storage.Provider}'.");
        }

        return services;
    }
}

/// <summary>
/// Fails startup when a provider was chosen without its settings: <c>Storage:Bucket</c> once <c>Storage:Provider</c>
/// is set, and for <c>s3</c> also well-formed endpoints and a complete key pair. With nothing configured, startup
/// continues and run recordings report that storage is not configured.
/// </summary>
public sealed class StorageOptionsValidator : IValidateOptions<StorageOptions>
{
    private readonly bool _providerChosen;

    public StorageOptionsValidator(bool providerChosen) => _providerChosen = providerChosen;

    public ValidateOptionsResult Validate(string? name, StorageOptions options)
    {
        var failures = new List<string>();
        var provider = options.Provider.ToString().ToLowerInvariant();

        if ((_providerChosen || options.Provider == StorageProvider.S3) && string.IsNullOrWhiteSpace(options.Bucket))
            failures.Add($"Storage:Bucket is required when Storage:Provider is '{provider}'.");


        if (options.Provider == StorageProvider.S3)
        {
            var s3 = options.S3;
            if (!IsHttpUrlOrEmpty(s3.Endpoint))
                failures.Add("Storage:S3:Endpoint must be an absolute http(s) URL, or empty for AWS S3.");
            if (string.IsNullOrWhiteSpace(s3.Region))
                failures.Add("Storage:S3:Region must not be empty.");
            if (string.IsNullOrWhiteSpace(s3.AccessKey) != string.IsNullOrWhiteSpace(s3.SecretKey))
                failures.Add("Storage:S3:AccessKey and Storage:S3:SecretKey must be set together (or both left empty for the AWS default credential chain).");
        }

        return failures.Count == 0 ? ValidateOptionsResult.Success : ValidateOptionsResult.Fail(failures);
    }

    private static bool IsHttpUrlOrEmpty(string? value) =>
        string.IsNullOrWhiteSpace(value) ||
        (Uri.TryCreate(value, UriKind.Absolute, out var uri) && (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps));
}
