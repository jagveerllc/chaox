using Chaox.Application.Entitlements;
using Chaox.Application.Simulations.Commands;
using Chaox.Application.Tests.TestSupport;
using Chaox.Domain.Simulations;
using Chaox.Domain.Workspaces;
using Jagveer.Platform.Contracts.Problems;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;
using Xunit;

namespace Chaox.Application.Tests.Simulations;

public class CreateSimulationCommandTests
{
    private readonly Mock<ISimulationRepository> _mockRepository;
    private readonly ILogger<CreateSimulationCommandHandler> _logger;
    private readonly CreateSimulationCommandHandler _handler;
    private readonly TestWorkspace _workspace = new();

    public CreateSimulationCommandTests()
    {
        _mockRepository = new Mock<ISimulationRepository>();
        _logger = NullLogger<CreateSimulationCommandHandler>.Instance;
        _handler = new CreateSimulationCommandHandler(
            _mockRepository.Object, _workspace.Access.Object, TimeProvider.System, _logger);
    }

    [Fact]
    public async Task Handle_ShouldCreateSimulationWithCorrectProperties()
    {
        // Arrange
        var ownerId = _workspace.User.Id;
        var command = new CreateSimulationCommand(
            ownerId,
            _workspace.Workspace.Slug,
            "Test Simulation",
            "A test description",
            "def setup(ctx): pass\ndef step(ctx, dt): pass",
            "{\"key\": \"value\"}",
            IsPublic: true);

        Simulation? capturedSimulation = null;

        _mockRepository
            .Setup(r => r.AddAsync(It.IsAny<Simulation>(), It.IsAny<CancellationToken>()))
            .Callback<Simulation, CancellationToken>((sim, _) => capturedSimulation = sim)
            .Returns(Task.CompletedTask);

        _mockRepository
            .Setup(r => r.SaveChangesAsync(It.IsAny<CancellationToken>()))
            .Returns(Task.CompletedTask);

        // Act
        var result = await _handler.Handle(command, CancellationToken.None);

        // Assert
        Assert.NotEqual(Guid.Empty, result);
        Assert.NotNull(capturedSimulation);
        Assert.Equal(ownerId, capturedSimulation!.CreatedByUserId);
        Assert.Equal(_workspace.Workspace.Id, capturedSimulation.WorkspaceId);
        Assert.Equal("Test Simulation", capturedSimulation.Name);
        Assert.Equal("A test description", capturedSimulation.Description);
        Assert.True(capturedSimulation.IsPublic);
        _mockRepository.Verify(r => r.AddAsync(It.IsAny<Simulation>(), It.IsAny<CancellationToken>()), Times.Once);
        _mockRepository.Verify(r => r.SaveChangesAsync(It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task Handle_ShouldCreateSimulationWithNullDescription()
    {
        // Arrange
        var ownerId = _workspace.User.Id;
        var command = new CreateSimulationCommand(
            ownerId,
            _workspace.Workspace.Slug,
            "Test Simulation",
            Description: null,
            SourceCode: "def setup(ctx): pass\ndef step(ctx, dt): pass",
            DefaultRunSettings: null,
            IsPublic: false);

        _mockRepository
            .Setup(r => r.AddAsync(It.IsAny<Simulation>(), It.IsAny<CancellationToken>()))
            .Returns(Task.CompletedTask);

        _mockRepository
            .Setup(r => r.SaveChangesAsync(It.IsAny<CancellationToken>()))
            .Returns(Task.CompletedTask);

        // Act
        var result = await _handler.Handle(command, CancellationToken.None);

        // Assert
        Assert.NotEqual(Guid.Empty, result);
        _mockRepository.Verify(r => r.AddAsync(
            It.Is<Simulation>(s => s.Description == null && !s.IsPublic),
            It.IsAny<CancellationToken>()), Times.Once);
    }

    [Fact]
    public async Task Handle_ShouldCreateInitialVersion()
    {
        // Arrange
        var ownerId = _workspace.User.Id;
        var sourceCode = "def setup(ctx): pass\ndef step(ctx, dt): pass";
        var command = new CreateSimulationCommand(
            ownerId,
            _workspace.Workspace.Slug,
            "Test Simulation",
            null,
            sourceCode,
            null,
            IsPublic: false);

        Simulation? capturedSimulation = null;

        _mockRepository
            .Setup(r => r.AddAsync(It.IsAny<Simulation>(), It.IsAny<CancellationToken>()))
            .Callback<Simulation, CancellationToken>((sim, _) => capturedSimulation = sim)
            .Returns(Task.CompletedTask);

        _mockRepository
            .Setup(r => r.SaveChangesAsync(It.IsAny<CancellationToken>()))
            .Returns(Task.CompletedTask);

        // Act
        await _handler.Handle(command, CancellationToken.None);

        // Assert
        Assert.NotNull(capturedSimulation);
        Assert.Single(capturedSimulation!.Versions);
        var version = capturedSimulation.Versions.First();
        Assert.Equal(1, version.VersionNumber);
        Assert.Equal(sourceCode, version.SourceCode);
        Assert.False(version.IsLocked);
    }

    [Fact]
    public async Task AtTheSimulationsLimit_CreatingIsRefused_UnderTheWorkspaceLock()
    {
        _workspace.Plan = TestWorkspace.Allowed(
            new Dictionary<string, int?> { [EntitlementKeys.Limits.Simulations] = 3 });
        _mockRepository.Setup(r => r.ExecuteLockedAsync(_workspace.Workspace.Id, It.IsAny<Func<Task<bool>>>(), It.IsAny<CancellationToken>()))
            .Returns((Guid _, Func<Task<bool>> action, CancellationToken _) => action());
        _mockRepository.Setup(r => r.CountByWorkspaceAsync(_workspace.Workspace.Id, It.IsAny<CancellationToken>())).ReturnsAsync(3);

        var ex = await Assert.ThrowsAsync<LimitReachedException>(() => _handler.Handle(
            new CreateSimulationCommand(_workspace.User.Id, _workspace.Workspace.Slug, "One more", null, "def setup(ctx): pass", null, false),
            CancellationToken.None));

        Assert.Equal(402, ex.Status);
        Assert.Equal(3, ex.Max);
        _mockRepository.Verify(r => r.AddAsync(It.IsAny<Simulation>(), It.IsAny<CancellationToken>()), Times.Never);
    }

    [Fact]
    public async Task AViewer_CannotCreateSimulations()
    {
        _workspace.Role = WorkspaceRole.Viewer;

        await Assert.ThrowsAsync<RuleException>(() => _handler.Handle(
            new CreateSimulationCommand(_workspace.User.Id, _workspace.Workspace.Slug, "Nope", null, "def setup(ctx): pass", null, false),
            CancellationToken.None));
    }
}
