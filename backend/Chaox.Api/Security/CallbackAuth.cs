using Microsoft.Extensions.Options;

namespace Chaox.Api.Security;

/// <summary>
/// The <c>CallbackAuth</c> section: the secret that the API and the cloudrunner sign their requests to each other with
/// (<c>CALLBACK_SECRET</c> on its side; <see cref="ServiceRequestAuth"/>).
/// </summary>
public sealed class CallbackAuthOptions
{
    public const string SectionName = "CallbackAuth";

    public string SharedSecret { get; set; } = string.Empty;
}

public static class CallbackAuthServiceCollectionExtensions
{
    public static IServiceCollection AddChaoxCallbackAuth(this IServiceCollection services, IConfiguration configuration)
    {
        services.AddOptions<CallbackAuthOptions>()
            .Bind(configuration.GetSection(CallbackAuthOptions.SectionName))
            .Validate(options => options.SharedSecret.Length > 0,
                "CallbackAuth:SharedSecret is required. Use the cloudrunner's CALLBACK_SECRET.")
            .ValidateOnStart();
        return services;
    }
}
