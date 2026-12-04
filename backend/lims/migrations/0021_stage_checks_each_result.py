"""Each review stage can be set to need every result of the certificate checked before it is signed."""

from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('lims', '0020_specification_per_stage'),
    ]

    operations = [
        migrations.AddField(
            model_name='workflowstage',
            name='check_each_result',
            field=models.BooleanField(default=False),
        ),
    ]
